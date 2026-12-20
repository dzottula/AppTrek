"""Idempotency keys for unsafe POST endpoints.

A request hashes its actor, method, path and JSON body. The first request inserts
and locks a row before running the handler and stores the response before commit.
A retry with the same key and payload replays that response; a retry with a
different payload is a ``409 idempotency_conflict``. Expired rows are purged by
the worker.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.pipeline import IdempotencyKey
from app.services.auth import utcnow


def request_hash(
    *,
    method: str,
    path: str,
    body: object,
    actor_id: uuid.UUID,
) -> str:
    canonical = {
        "actor": str(actor_id),
        "method": method.upper(),
        "path": path,
        "body": body,
    }
    encoded = json.dumps(
        canonical,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _conflict(key: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="idempotency_conflict",
        message="the Idempotency-Key was already used with a different request",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "idempotency_conflict",
                "message": f"key {key} is bound to another payload",
            }
        ],
    )


def _in_progress(key: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="idempotency_in_progress",
        message="a request with this Idempotency-Key is still in progress",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "idempotency_in_progress",
                "message": f"key {key} has no stored response yet",
            }
        ],
    )


def begin(
    db: Session,
    *,
    key: str,
    digest: str,
    ttl_hours: int,
    now: datetime | None = None,
) -> tuple[IdempotencyKey, dict | None]:
    """Lock the key row and return ``(row, replay)``.

    ``replay`` is ``{"status": int, "body": dict}`` when the request already
    completed, otherwise ``None`` and the caller must run the handler.
    """
    if not key or len(key) > 255:
        raise DomainError(
            status_code=422,
            reason_code="invalid_idempotency_key",
            message="Idempotency-Key must be 1..255 characters",
        )
    moment = now or utcnow()
    expires_at = moment + timedelta(hours=ttl_hours)
    inserted = db.execute(
        pg_insert(IdempotencyKey)
        .values(
            key=key,
            request_hash=digest,
            created_at=moment,
            expires_at=expires_at,
        )
        .on_conflict_do_nothing(index_elements=[IdempotencyKey.key])
        .returning(IdempotencyKey.key)
    ).scalar_one_or_none()
    row = db.execute(
        select(IdempotencyKey)
        .where(IdempotencyKey.key == key)
        .with_for_update()
    ).scalar_one()
    if row.expires_at <= moment:
        row.request_hash = digest
        row.response_status = None
        row.response_body = None
        row.created_at = moment
        row.expires_at = expires_at
        db.flush()
        return row, None
    if inserted is not None:
        return row, None
    if row.request_hash != digest:
        raise _conflict(key)
    if row.response_status is None or row.response_body is None:
        raise _in_progress(key)
    return row, {
        "status": row.response_status,
        "body": dict(row.response_body),
    }


def store_response(
    db: Session,
    row: IdempotencyKey,
    *,
    status: int,
    body: dict,
) -> None:
    row.response_status = status
    row.response_body = body
    db.flush()


def discard(
    db: Session,
    *,
    key: str,
    digest: str,
) -> None:
    """Remove an unfinished row after a rejected request.

    Some service rejections commit their audit event before raising, which would
    otherwise leave a key row without a response. Deleting and committing keeps
    a retry able to start cleanly.
    """
    row = db.execute(
        select(IdempotencyKey)
        .where(IdempotencyKey.key == key)
        .with_for_update()
    ).scalar_one_or_none()
    if row is not None and row.request_hash == digest and row.response_status is None:
        db.delete(row)
        db.commit()


def purge_expired(
    db: Session,
    *,
    now: datetime | None = None,
) -> int:
    moment = now or utcnow()
    result = db.execute(
        delete(IdempotencyKey).where(IdempotencyKey.expires_at <= moment)
    )
    db.commit()
    return result.rowcount or 0
