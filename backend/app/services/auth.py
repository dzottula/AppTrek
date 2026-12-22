"""Authentication primitives: email normalization, sessions, rate limiting."""

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import Settings
from app.models.auth import (
    ApiToken,
    AuthSession,
    LoginAttempt,
    LoginChallenge,
    TotpBackupCode,
)
from app.models.human_account import HumanAccount
from app.security.crypto import decrypt_secret_any
from app.security.tokens import csrf_token_for, generate_token, hash_token
from app.security.totp import hash_backup_code, verify_code

ALL_SCOPES = frozenset(
    {
        "me:read",
        "participants:read",
        "participants:write",
        "instance:members:read",
        "instance:members:write",
        "projects:members:read",
        "projects:members:write",
        "projects:read",
        "projects:write",
        "tasks:read",
        "tasks:write",
        "documents:read",
        "documents:write",
        "proposals:read",
        "proposals:write",
        "invitations:write",
        "discussions:read",
        "discussions:write",
        "votes:read",
        "votes:write",
        "admin:stop",
        "events:read",
        "jobs:read",
        "models:read",
        "models:write",
        "colleagues:read",
        "colleagues:write",
        "runs:read",
        "budget:read",
        "budget:write",
    }
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def normalize_email(value: str) -> str:
    return value.strip().lower()


def create_session(
    db: Session,
    *,
    participant_id: uuid.UUID,
    settings: Settings,
    ip: str | None,
    user_agent: str | None,
) -> tuple[str, str, AuthSession]:
    """Create a session and return ``(raw_token, csrf_token, session)``."""

    raw_token = generate_token()
    csrf_token = csrf_token_for(settings.app_secret_key, raw_token)
    now = utcnow()
    session = AuthSession(
        participant_id=participant_id,
        token_hash=hash_token(raw_token),
        csrf_secret_hash=hash_token(csrf_token),
        created_at=now,
        last_seen_at=now,
        expires_at=now + timedelta(hours=settings.session_ttl_hours),
        ip=ip,
        user_agent=(user_agent[:512] if user_agent else None),
    )
    db.add(session)
    db.flush()
    return raw_token, csrf_token, session


def recent_failure_count(
    db: Session,
    *,
    email: str,
    ip: str,
    window_seconds: int,
    kind: str = "password",
) -> int:
    cutoff = utcnow() - timedelta(seconds=window_seconds)
    stmt = (
        select(func.count())
        .select_from(LoginAttempt)
        .where(
            LoginAttempt.email == email,
            LoginAttempt.ip == ip,
            LoginAttempt.kind == kind,
            LoginAttempt.success.is_(False),
            LoginAttempt.occurred_at >= cutoff,
        )
    )
    return int(db.execute(stmt).scalar_one())


def recent_totp_failure_count(
    db: Session,
    *,
    email: str | None = None,
    ip: str | None = None,
    window_seconds: int,
) -> int:
    """Count failed TOTP attempts in the window, optionally by account or IP.

    Account and IP ceilings are evaluated separately: counting the account by
    email alone stops an attacker from spreading guesses over many addresses.
    """

    cutoff = utcnow() - timedelta(seconds=window_seconds)
    stmt = select(func.count()).select_from(LoginAttempt).where(
        LoginAttempt.kind == "totp",
        LoginAttempt.success.is_(False),
        LoginAttempt.occurred_at >= cutoff,
    )
    if email is not None:
        stmt = stmt.where(LoginAttempt.email == email)
    if ip is not None:
        stmt = stmt.where(LoginAttempt.ip == ip)
    return int(db.execute(stmt).scalar_one())


def record_login_attempt(
    db: Session,
    *,
    email: str,
    ip: str,
    success: bool,
    kind: str = "password",
) -> None:
    db.add(
        LoginAttempt(
            email=email, ip=ip, success=success, kind=kind, occurred_at=utcnow()
        )
    )
    db.flush()


@dataclass
class PasswordLoginResult:
    totp_required: bool
    challenge: LoginChallenge | None = None
    raw_token: str | None = None
    csrf_token: str | None = None
    session: AuthSession | None = None


def issue_login_challenge(
    db: Session,
    *,
    settings: Settings,
    participant_id: uuid.UUID,
    now: datetime,
    purpose: str = "login",
    invitation_id: uuid.UUID | None = None,
) -> LoginChallenge:
    challenge = LoginChallenge(
        participant_id=participant_id,
        purpose=purpose,
        invitation_id=invitation_id,
        created_at=now,
        expires_at=now + timedelta(seconds=settings.login_challenge_ttl_seconds),
    )
    db.add(challenge)
    db.flush()
    return challenge


def begin_password_login(
    db: Session,
    *,
    settings: Settings,
    account: HumanAccount,
    now: datetime,
    ip: str | None,
    user_agent: str | None,
    purpose: str = "login",
    invitation_id: uuid.UUID | None = None,
) -> PasswordLoginResult:
    """After a verified password, open a TOTP challenge or a session.

    Shared by the login endpoint and invitation acceptance so both enforce the
    same second-factor identity rules.
    """

    if account.totp_enabled:
        challenge = issue_login_challenge(
            db,
            settings=settings,
            participant_id=account.participant_id,
            now=now,
            purpose=purpose,
            invitation_id=invitation_id,
        )
        return PasswordLoginResult(totp_required=True, challenge=challenge)

    account.failed_login_count = 0
    account.last_login_at = now
    raw_token, csrf_token, session = create_session(
        db,
        participant_id=account.participant_id,
        settings=settings,
        ip=ip,
        user_agent=user_agent,
    )
    return PasswordLoginResult(
        totp_required=False,
        raw_token=raw_token,
        csrf_token=csrf_token,
        session=session,
    )


@dataclass
class SecondFactorResult:
    status_code: int
    reason: str | None
    account: HumanAccount | None = None
    method: str | None = None
    challenge: LoginChallenge | None = None
    retry_after: int | None = None

    @property
    def ok(self) -> bool:
        return self.status_code == 200


def verify_second_factor(
    db: Session,
    *,
    settings: Settings,
    challenge_id: uuid.UUID,
    code: str,
    ip: str,
    now: datetime,
    purpose: str = "login",
    invitation_id: uuid.UUID | None = None,
    expected_email: str | None = None,
) -> SecondFactorResult:
    """Verify a TOTP or backup code against a locked challenge.

    The challenge, invitation binding and account email are all checked before
    any code is accepted. Rate limiting is evaluated first so a locked challenge
    always reports ``429`` even though it also has ``consumed_at`` set. A wrong
    code increments the challenge counter and, on reaching the limit, locks the
    challenge; the *next* request then receives ``429``.
    """

    max_attempts = settings.totp_max_attempts
    window = settings.login_rate_limit_window_seconds
    # Use the same lock order as password changes: account, then challenge.
    account_id = db.scalar(select(LoginChallenge.participant_id).where(
        LoginChallenge.id == challenge_id
    ))
    if account_id is None:
        return SecondFactorResult(401, "invalid_challenge")
    account = db.get(HumanAccount, account_id, with_for_update=True, populate_existing=True)
    challenge = db.execute(
        select(LoginChallenge)
        .where(LoginChallenge.id == challenge_id)
        .with_for_update()
    ).scalar_one_or_none()
    if challenge is None:
        return SecondFactorResult(401, "invalid_challenge")

    if account is None or not account.totp_enabled or not account.totp_secret:
        return SecondFactorResult(401, "totp_unavailable")

    account_failures = recent_totp_failure_count(
        db, email=account.email, window_seconds=window
    )
    ip_failures = recent_totp_failure_count(
        db, ip=ip, window_seconds=window
    )
    if (
        challenge.locked_at is not None
        or challenge.attempts >= max_attempts
        or account_failures >= max_attempts
        or ip_failures >= max_attempts
    ):
        if challenge.locked_at is None:
            challenge.locked_at = now
            challenge.consumed_at = now
        return SecondFactorResult(
            429, "rate_limited", account=account, retry_after=window
        )

    if (
        challenge.consumed_at is not None
        or challenge.expires_at <= now
        or challenge.purpose != purpose
        or challenge.invitation_id != invitation_id
        or (expected_email is not None and account.email != expected_email)
    ):
        return SecondFactorResult(401, "invalid_challenge")

    secret = decrypt_secret_any(settings, account.totp_secret)
    method = None
    if verify_code(secret, code, now.timestamp()):
        method = "totp"
    else:
        backup = db.execute(
            select(TotpBackupCode)
            .where(
                TotpBackupCode.participant_id == account.participant_id,
                TotpBackupCode.code_hash == hash_backup_code(code),
                TotpBackupCode.used_at.is_(None),
            )
            .with_for_update()
        ).scalar_one_or_none()
        if backup is not None:
            backup.used_at = now
            method = "backup_code"

    if method is None:
        challenge.attempts += 1
        record_login_attempt(
            db, email=account.email, ip=ip, success=False, kind="totp"
        )
        if challenge.attempts >= max_attempts:
            challenge.locked_at = now
            challenge.consumed_at = now
        return SecondFactorResult(401, "invalid_code", account=account)

    challenge.consumed_at = now
    account.failed_login_count = 0
    account.last_login_at = now
    record_login_attempt(
        db, email=account.email, ip=ip, success=True, kind="totp"
    )
    return SecondFactorResult(
        200, None, account=account, method=method, challenge=challenge
    )


def find_api_token(db: Session, raw_token: str) -> ApiToken | None:
    stmt = select(ApiToken).where(ApiToken.token_hash == hash_token(raw_token))
    return db.execute(stmt).scalar_one_or_none()
