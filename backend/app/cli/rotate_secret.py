"""Rotate ``APP_SECRET_KEY``: re-encrypt secrets at rest and revoke API tokens.

Run with the *new* key in ``APP_SECRET_KEY`` and the former key(s) in
``APP_SECRET_PREVIOUS_KEYS`` (comma-separated)::

    python -m app.cli.rotate_secret --dry-run
    python -m app.cli.rotate_secret

``--dry-run`` only checks that every stored value decrypts with one of the
configured keys and changes nothing. The live run re-encrypts
``human_account.totp_secret``, ``model_provider.api_key_encrypted``, encrypted SIWC credentials and pending grants, and
``repository_binding.token_encrypted`` with the new key and revokes every API
token that is not revoked yet (scoped token digests are HMACs of the key and
cannot be recomputed from the stored hash). Everything is written in one
transaction; after the commit every row is read back and checked against the
new key. Running the live mode again with the same keys is safe.

A value no configured key can decrypt aborts the live run before anything is
written: add the missing former key to ``APP_SECRET_PREVIOUS_KEYS`` and run
again. ``"verified": false`` is reported after the transaction has already
been committed, with a non-zero exit code.

The JSON summary on stdout holds counters only. No key, ciphertext or
plaintext value is ever printed or logged.

Exit codes: ``0`` success, ``1`` failed (undecryptable value, verification
failed, database error), ``2`` invalid configuration.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass

from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.config import Settings
from app.db import build_engine, build_sessionmaker
from app.models.auth import ApiToken
from app.models.gateway import ChatPlan, ModelProvider
from app.models.diagnostics import PlanLogin
from app.models.human_account import HumanAccount
from app.models.repository import RepositoryBinding
from app.security.crypto import (
    SecretCipherError,
    decrypt_secret,
    decrypt_secret_any,
    encrypt_secret,
    split_previous_keys,
)
from app.services.audit import record_audit
from app.services.auth import utcnow

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2

COUNTERS = ("totp", "provider_keys", "repo_tokens")


@dataclass(frozen=True)
class _Target:
    model: type
    key: str
    column: str
    counter: str


_TARGETS = (
    _Target(HumanAccount, "participant_id", "totp_secret", "totp"),
    _Target(ModelProvider, "id", "api_key_encrypted", "provider_keys"),
    _Target(ChatPlan, "provider_id", "credentials", "provider_keys"),
    _Target(ChatPlan, "provider_id", "pending", "provider_keys"),
    _Target(PlanLogin, "project_id", "credentials", "provider_keys"),
    _Target(PlanLogin, "project_id", "pending", "provider_keys"),
    _Target(RepositoryBinding, "id", "token_encrypted", "repo_tokens"),
)


class RotationAborted(RuntimeError):
    """A stored value changed while the rotation was rewriting it."""


def _zeroed() -> dict[str, int]:
    return {counter: 0 for counter in COUNTERS}


def _stored_values(db: Session, target: _Target) -> list[str]:
    column = getattr(target.model, target.column)
    statement = select(column).where(column.isnot(None), column != "")
    return list(db.execute(statement).scalars())


def _active_token_ids(db: Session) -> list:
    return (
        db.execute(select(ApiToken.id).where(ApiToken.revoked_at.is_(None)))
        .scalars()
        .all()
    )


def _scan(
    db: Session, settings: Settings, *, rewrite: bool
) -> tuple[dict[str, int], dict[str, int]]:
    """Decrypt every stored value and optionally re-encrypt it in place.

    Returns the ``(decryptable, undecryptable)`` counters per column. Each
    rewrite only touches a row whose ciphertext is still the one that was
    read, so a concurrent write is never overwritten.
    """

    decryptable = _zeroed()
    undecryptable = _zeroed()
    for target in _TARGETS:
        key = getattr(target.model, target.key)
        column = getattr(target.model, target.column)
        table = target.model.__table__
        rows = db.execute(
            select(key, column).where(column.isnot(None), column != "")
        ).all()
        for row_id, value in rows:
            try:
                plaintext = decrypt_secret_any(settings, value)
            except SecretCipherError:
                undecryptable[target.counter] += 1
                continue
            decryptable[target.counter] += 1
            if not rewrite:
                continue
            ciphertext = encrypt_secret(settings.app_secret_key, plaintext)
            result = db.execute(
                update(table)
                .where(key == row_id, column == value)
                .values({target.column: ciphertext})
            )
            if result.rowcount != 1:
                raise RotationAborted(
                    "a stored value changed during the rotation; nothing was "
                    "written, run again"
                )
    return decryptable, undecryptable


def _revoke_tokens(db: Session, *, now) -> int:
    """Revoke every token that is not revoked yet and audit each revocation.

    Scoped token digests are HMACs of the installation secret: once the key
    changes they can neither be recomputed nor looked up, so the tokens are
    revoked instead of being left in a state that silently stopped working.
    """

    token_ids = _active_token_ids(db)
    for token_id in token_ids:
        record_audit(
            db,
            action="token.revoke",
            result="allow",
            target_type="api_token",
            target_id=str(token_id),
            reason="secret_rotation",
        )
    db.execute(
        update(ApiToken.__table__)
        .where(ApiToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    return len(token_ids)


def _verify(db: Session, settings: Settings) -> bool:
    """True when every stored value decrypts with the current key alone."""

    for target in _TARGETS:
        for value in _stored_values(db, target):
            try:
                decrypt_secret(settings.app_secret_key, value)
            except (SecretCipherError, ValueError):
                return False
    return True


def rotate(settings: Settings, *, dry_run: bool) -> dict:
    """Run the rotation (or the dry run) and return the JSON summary."""

    engine = build_engine(settings.database_url)
    try:
        session_factory = build_sessionmaker(engine)
        with session_factory() as db:
            rewrite = not dry_run
            decryptable, undecryptable = _scan(db, settings, rewrite=rewrite)
            summary: dict = {
                "dry_run": dry_run,
                "undecryptable": undecryptable,
            }
            if dry_run:
                summary["checked"] = decryptable
                summary["active_tokens"] = len(_active_token_ids(db))
                summary["ok"] = not any(undecryptable.values())
                db.rollback()
                return summary
            if any(undecryptable.values()):
                db.rollback()
                summary.update(
                    rotated=_zeroed(),
                    revoked_tokens=0,
                    committed=False,
                    verified=False,
                )
                return summary
            revoked = _revoke_tokens(db, now=utcnow())
            record_audit(
                db,
                action="secret.rotate",
                result="allow",
                target_type="instance",
                details={"rotated": decryptable, "revoked_tokens": revoked},
            )
            db.commit()
        with session_factory() as db:
            verified = _verify(db, settings)
        summary.update(
            rotated=decryptable,
            revoked_tokens=revoked,
            committed=True,
            verified=verified,
        )
        return summary
    finally:
        engine.dispose()


def config_error(settings: Settings) -> str | None:
    """Why the configuration cannot rotate, or ``None`` when it can."""

    previous = split_previous_keys(settings.app_secret_previous_keys)
    if not settings.app_secret_key:
        return "APP_SECRET_KEY must hold the new key"
    if not previous:
        return (
            "APP_SECRET_PREVIOUS_KEYS must list the former key(s), "
            "comma-separated"
        )
    if settings.app_secret_key in previous:
        return (
            "APP_SECRET_PREVIOUS_KEYS must not contain the new APP_SECRET_KEY"
        )
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.cli.rotate_secret",
        description=(
            "Re-encrypt stored secrets with the new APP_SECRET_KEY and revoke "
            "API tokens issued under the former key."
        ),
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="only check that every stored value decrypts; change nothing",
    )
    args = parser.parse_args(argv)

    try:
        settings = Settings()
    except ValidationError as exc:
        fields = ", ".join(
            ".".join(str(part) for part in error["loc"]) for error in exc.errors()
        )
        print(f"error: invalid configuration ({fields})", file=sys.stderr)
        return EXIT_USAGE
    error = config_error(settings)
    if error is not None:
        print(f"error: {error}", file=sys.stderr)
        return EXIT_USAGE

    try:
        summary = rotate(settings, dry_run=args.dry_run)
    except RotationAborted as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_FAILED
    except SQLAlchemyError as exc:
        print(
            f"error: database operation failed ({type(exc).__name__})",
            file=sys.stderr,
        )
        return EXIT_FAILED

    print(json.dumps(summary, sort_keys=True))
    if any(summary["undecryptable"].values()):
        print(
            "error: some stored values cannot be decrypted with the configured "
            "keys; add the missing former key to APP_SECRET_PREVIOUS_KEYS and "
            "run again",
            file=sys.stderr,
        )
        return EXIT_FAILED
    if summary.get("verified") is False:
        print(
            "error: verification failed after the changes were committed; keep "
            "APP_SECRET_PREVIOUS_KEYS and investigate before removing the "
            "former key",
            file=sys.stderr,
        )
        return EXIT_FAILED
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
