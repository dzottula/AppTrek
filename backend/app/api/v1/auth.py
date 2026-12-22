"""Authentication endpoints: bootstrap, login/logout, sessions and TOTP."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select, text, update
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    get_db,
    get_principal,
    require_csrf,
    require_session,
)
from app.api.v1.schemas import (
    BootstrapRequest,
    PasswordChangeRequest,
    LoginRequest,
    LoginTotpRequest,
    TotpDisableRequest,
    TotpVerifyRequest,
)
from app.config import Settings
from app.core.logging import request_id_var
from app.models.auth import AuthSession, LoginChallenge, TotpBackupCode
from app.models.human_account import HumanAccount
from app.models.membership import Membership
from app.models.participant import Participant
from app.security.crypto import decrypt_secret_any, encrypt_secret
from app.security.tokens import constant_time_equal, csrf_token_for
from app.security.totp import (
    generate_backup_codes,
    generate_secret,
    hash_backup_code,
    provisioning_uri,
    verify_code,
)
from app.services.audit import record_audit
from app.services.auth import (
    begin_password_login,
    create_session,
    normalize_email,
    recent_failure_count,
    record_login_attempt,
    utcnow,
    verify_second_factor,
)
from app.services.membership import list_memberships
from app.services.participants import (
    create_human,
    find_account_by_email,
    find_participant_by_handle,
    resolve_handle,
)

router = APIRouter()

BOOTSTRAP_LOCK_KEY = 9_110_002
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost", "testclient"})


def _is_loopback_host(host: str | None) -> bool:
    if not host:
        return False
    normalized = host.strip().lower()
    if normalized in LOOPBACK_HOSTS:
        return True
    return normalized.startswith("127.")


def _participant_dict(participant) -> dict:
    return {
        "id": str(participant.id),
        "handle": participant.handle,
        "kind": participant.kind,
        "display_name": participant.display_name,
        "archived": participant.archived_at is not None,
    }


def _require_valid_email(email: str) -> str:
    normalized = normalize_email(email)
    if "@" not in normalized or "." not in normalized.split("@")[-1]:
        raise HTTPException(status_code=422, detail="invalid email")
    return normalized


def _set_session_cookie(response: JSONResponse, raw_token: str, settings: Settings) -> None:
    response.set_cookie(
        key=settings.session_cookie_name,
        value=raw_token,
        max_age=settings.session_ttl_hours * 3600,
        httponly=True,
        samesite="lax",
        secure=settings.session_cookie_secure,
        path="/",
    )


def _audit(
    db: Session,
    request: Request,
    *,
    action: str,
    result: str,
    actor_participant_id=None,
    target_type=None,
    target_id=None,
    reason=None,
    details=None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor_participant_id,
        target_type=target_type,
        target_id=target_id,
        reason=reason,
        details=details,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


@router.post("/auth/bootstrap", status_code=201)
def bootstrap(
    body: BootstrapRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> dict:
    """Create the one-time installation owner.

    Serialized through a transaction-scoped advisory lock so two concurrent
    callers cannot both create an owner.
    """

    settings: Settings = request.app.state.settings
    # Behind the deployment nginx every request arrives from the proxy address,
    # so the loopback check must use the effective client IP (the same one the
    # audit log records) instead of the raw socket peer.
    host = client_ip(request)
    setup_header = request.headers.get("X-Setup-Token", "")
    remote_allowed = bool(settings.setup_token) and constant_time_equal(
        setup_header, settings.setup_token
    )
    if not _is_loopback_host(host) and not remote_allowed:
        _audit(
            db,
            request,
            action="auth.bootstrap",
            result="deny",
            reason="bootstrap_restricted",
        )
        db.commit()
        raise HTTPException(status_code=403, detail="bootstrap restricted")

    db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": BOOTSTRAP_LOCK_KEY})
    existing = db.execute(select(HumanAccount.participant_id).limit(1)).first()
    if existing is not None:
        _audit(db, request, action="auth.bootstrap", result="deny", reason="owner_exists")
        db.commit()
        raise HTTPException(status_code=409, detail="owner already exists")

    email = _require_valid_email(body.email)
    requested_handle = (body.handle or "").strip()
    if (
        requested_handle
        and find_participant_by_handle(db, requested_handle) is not None
    ):
        raise HTTPException(status_code=409, detail="handle already taken")
    handle = resolve_handle(db, handle=requested_handle, email=email)
    now = utcnow()
    hasher = request.app.state.password_hasher
    participant, _account = create_human(
        db,
        handle=handle,
        display_name=body.display_name,
        email=email,
        password_hash=hasher.hash(body.password),
        now=now,
    )
    db.add(
        Membership(
            participant_id=participant.id,
            scope_kind="instance",
            scope_id=None,
            role="admin",
            created_at=now,
        )
    )
    _audit(
        db,
        request,
        action="auth.bootstrap",
        result="allow",
        actor_participant_id=participant.id,
        target_type="participant",
        target_id=str(participant.id),
    )
    db.commit()
    return {"participant": _participant_dict(participant)}


@router.post("/auth/login")
def login(
    body: LoginRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    settings: Settings = request.app.state.settings
    email = _require_valid_email(body.email)
    ip = client_ip(request)
    now = utcnow()

    failures = recent_failure_count(
        db,
        email=email,
        ip=ip,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if failures >= settings.login_rate_limit_max:
        _audit(
            db,
            request,
            action="auth.login",
            result="deny",
            target_type="email",
            reason="rate_limited",
        )
        db.commit()
        raise HTTPException(
            status_code=429,
            detail="too many login attempts",
            headers={"Retry-After": str(settings.login_rate_limit_window_seconds)},
        )

    hasher = request.app.state.password_hasher
    account = find_account_by_email(db, email, lock=True)

    participant = (
        db.get(Participant, account.participant_id)
        if account is not None
        else None
    )
    if (
        account is None
        or participant is None
        or participant.archived_at is not None
    ):
        # Equalize timing with a real Argon2 verification.
        hasher.verify(request.app.state.dummy_password_hash, body.password)
        record_login_attempt(db, email=email, ip=ip, success=False)
        _audit(db, request, action="auth.login", result="deny", reason="invalid_credentials")
        db.commit()
        raise HTTPException(status_code=401, detail="invalid credentials")

    if account.locked_until is not None and account.locked_until > now:
        hasher.verify(request.app.state.dummy_password_hash, body.password)
        record_login_attempt(db, email=email, ip=ip, success=False)
        _audit(
            db,
            request,
            action="auth.login",
            result="deny",
            actor_participant_id=account.participant_id,
            reason="locked",
        )
        db.commit()
        raise HTTPException(status_code=401, detail="invalid credentials")

    if not hasher.verify(account.password_hash, body.password):
        account.failed_login_count += 1
        record_login_attempt(db, email=email, ip=ip, success=False)
        _audit(
            db,
            request,
            action="auth.login",
            result="deny",
            actor_participant_id=account.participant_id,
            reason="invalid_credentials",
        )
        db.commit()
        raise HTTPException(status_code=401, detail="invalid credentials")

    result = begin_password_login(
        db,
        settings=settings,
        account=account,
        now=now,
        ip=ip,
        user_agent=request.headers.get("user-agent"),
    )
    record_login_attempt(db, email=email, ip=ip, success=True)
    if result.totp_required:
        _audit(
            db,
            request,
            action="auth.login.password",
            result="allow",
            actor_participant_id=account.participant_id,
            details={"method": "password", "second_factor": "required"},
        )
        db.commit()
        return {
            "totp_required": True,
            "challenge_id": str(result.challenge.id),
        }

    participant = db.get(Participant, account.participant_id)
    _audit(
        db,
        request,
        action="auth.login",
        result="allow",
        actor_participant_id=account.participant_id,
        details={"method": "password"},
    )
    db.commit()
    response = JSONResponse(
        {
            "totp_required": False,
            "csrf_token": result.csrf_token,
            "participant": _participant_dict(participant),
        }
    )
    _set_session_cookie(response, result.raw_token, settings)
    return response


@router.post("/auth/login/totp")
def login_totp(
    body: LoginTotpRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    settings: Settings = request.app.state.settings
    now = utcnow()
    ip = client_ip(request)

    result = verify_second_factor(
        db,
        settings=settings,
        challenge_id=body.challenge_id,
        code=body.code,
        ip=ip,
        now=now,
    )
    if result.status_code == 429:
        _audit(
            db,
            request,
            action="auth.login.totp",
            result="deny",
            actor_participant_id=(
                result.account.participant_id if result.account else None
            ),
            reason="rate_limited",
        )
        db.commit()
        raise HTTPException(
            status_code=429,
            detail="too many second-factor attempts",
            headers={"Retry-After": str(result.retry_after or 0)},
        )
    if not result.ok:
        _audit(
            db,
            request,
            action="auth.login.totp",
            result="deny",
            actor_participant_id=(
                result.account.participant_id if result.account else None
            ),
            reason=result.reason,
        )
        db.commit()
        raise HTTPException(status_code=401, detail="invalid challenge")

    account = result.account
    raw_token, csrf_token, _session = create_session(
        db,
        participant_id=account.participant_id,
        settings=settings,
        ip=ip,
        user_agent=request.headers.get("user-agent"),
    )
    participant = db.get(Participant, account.participant_id)
    _audit(
        db,
        request,
        action="auth.login",
        result="allow",
        actor_participant_id=account.participant_id,
        details={"method": result.method},
    )
    db.commit()
    response = JSONResponse(
        {
            "totp_required": False,
            "csrf_token": csrf_token,
            "participant": _participant_dict(participant),
        }
    )
    _set_session_cookie(response, raw_token, settings)
    return response


@router.post("/auth/logout")
def logout(
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
):
    settings: Settings = request.app.state.settings
    if principal.session is not None:
        principal.session.revoked_at = utcnow()
    _audit(
        db,
        request,
        action="auth.logout",
        result="allow",
        actor_participant_id=principal.participant_id,
    )
    db.commit()
    response = JSONResponse({"status": "ok"})
    response.delete_cookie(settings.session_cookie_name, path="/")
    return response


@router.get("/auth/me")
def me(
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    account = db.get(HumanAccount, principal.participant_id)
    memberships = list_memberships(db, principal.participant_id)
    csrf_token = None
    if principal.auth_kind == "session":
        settings: Settings = request.app.state.settings
        raw_session = request.cookies.get(settings.session_cookie_name)
        if raw_session:
            csrf_token = csrf_token_for(settings.app_secret_key, raw_session)
    return {
        "participant": _participant_dict(principal.participant),
        "auth": principal.auth_kind,
        "session_id": str(principal.session.id) if principal.session else None,
        "csrf_token": csrf_token,
        "totp_enabled": bool(account and account.totp_enabled),
        "memberships": [
            {
                "scope_kind": m.scope_kind,
                "scope_id": str(m.scope_id) if m.scope_id else None,
                "role": m.role,
            }
            for m in memberships
        ],
    }


@router.post("/auth/totp/enable")
def totp_enable(
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    settings: Settings = request.app.state.settings
    account = _lock_account(db, principal)
    if account.totp_enabled:
        raise HTTPException(status_code=409, detail="TOTP already enabled")

    secret = generate_secret()
    account.totp_secret = encrypt_secret(settings.app_secret_key, secret)

    # Replace any codes from a previous, unconfirmed enrollment.
    for existing in db.execute(
        select(TotpBackupCode).where(
            TotpBackupCode.participant_id == principal.participant_id
        )
    ).scalars():
        db.delete(existing)
    backup_codes = generate_backup_codes(settings.totp_backup_code_count)
    for code in backup_codes:
        db.add(
            TotpBackupCode(
                participant_id=principal.participant_id,
                code_hash=hash_backup_code(code),
            )
        )
    _audit(
        db,
        request,
        action="auth.totp.enable",
        result="allow",
        actor_participant_id=principal.participant_id,
    )
    db.commit()
    return {
        "secret": secret,
        "provisioning_uri": provisioning_uri(
            secret_b32=secret, account_name=account.email, issuer=settings.totp_issuer
        ),
        "backup_codes": backup_codes,
    }


@router.post("/auth/totp/verify")
def totp_verify(
    body: TotpVerifyRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    settings: Settings = request.app.state.settings
    account = _lock_account(db, principal)
    if not account.totp_secret:
        raise HTTPException(status_code=400, detail="TOTP enrollment not started")
    secret = decrypt_secret_any(settings, account.totp_secret)
    if not verify_code(secret, body.code, utcnow().timestamp()):
        _audit(
            db,
            request,
            action="auth.totp.verify",
            result="deny",
            actor_participant_id=principal.participant_id,
            reason="invalid_code",
        )
        db.commit()
        raise HTTPException(status_code=400, detail="invalid code")
    if not account.totp_enabled:
        account.totp_enabled_at = utcnow()
    _audit(
        db,
        request,
        action="auth.totp.verify",
        result="allow",
        actor_participant_id=principal.participant_id,
    )
    db.commit()
    return {"totp_enabled": True}


@router.post("/auth/totp/disable")
def totp_disable(
    body: TotpDisableRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    account = _lock_account(db, principal)
    hasher = request.app.state.password_hasher
    if not hasher.verify(account.password_hash, body.password):
        _audit(
            db,
            request,
            action="auth.totp.disable",
            result="deny",
            actor_participant_id=principal.participant_id,
            reason="invalid_password",
        )
        db.commit()
        raise HTTPException(status_code=400, detail="invalid password")
    account.totp_secret = None
    account.totp_enabled_at = None
    for existing in db.execute(
        select(TotpBackupCode).where(
            TotpBackupCode.participant_id == principal.participant_id
        )
    ).scalars():
        db.delete(existing)
    _audit(
        db,
        request,
        action="auth.totp.disable",
        result="allow",
        actor_participant_id=principal.participant_id,
    )
    db.commit()
    return {"totp_enabled": False}


def _active_sessions(principal, now):
    return (
        AuthSession.participant_id == principal.participant_id,
        AuthSession.revoked_at.is_(None),
        AuthSession.expires_at > now,
    )


@router.get("/auth/sessions")
def own_sessions(principal: Principal = Depends(require_session), db: Session = Depends(get_db)):
    rows = db.scalars(select(AuthSession).where(
        *_active_sessions(principal, utcnow())
    ).order_by(AuthSession.last_seen_at.desc()))
    return {"sessions": [
        {"id": row.id, "current": row.id == principal.session.id,
         "created_at": row.created_at, "last_seen_at": row.last_seen_at,
         "expires_at": row.expires_at}
        for row in rows
    ]}


def _lock_account(db, principal):
    require_session(principal)
    account = db.get(HumanAccount, principal.participant_id, with_for_update=True)
    active = db.scalar(select(AuthSession.id).where(
        *_active_sessions(principal, utcnow()), AuthSession.id == principal.session.id
    ).with_for_update())
    if not account or active is None:
        raise HTTPException(401, "authentication required")
    return account


@router.delete("/auth/sessions/{session_id}")
def revoke_other_session(session_id: uuid.UUID, request: Request,
                         principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _lock_account(db, principal)
    if session_id == principal.session.id:
        raise HTTPException(409, "use logout")
    now = utcnow()
    changed = db.execute(update(AuthSession).where(
        *_active_sessions(principal, now), AuthSession.id == session_id
    ).values(revoked_at=now).execution_options(synchronize_session=False))
    _audit(db, request, action="auth.session.revoke", actor_participant_id=principal.participant_id,
           result="allow" if changed.rowcount else "deny")
    db.commit()
    if not changed.rowcount:
        raise HTTPException(404, "session not found")
    return {"status": "ok"}


@router.post("/auth/password")
def change_password(body: PasswordChangeRequest, request: Request,
                    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    account = _lock_account(db, principal)
    settings = request.app.state.settings
    hasher = request.app.state.password_hasher
    ip = client_ip(request)
    failures = recent_failure_count(db, email=account.email, ip=ip,
                                    window_seconds=settings.login_rate_limit_window_seconds)
    limited = failures >= settings.login_rate_limit_max
    if limited or not hasher.verify(account.password_hash, body.current_password):
        if not limited:
            record_login_attempt(db, email=account.email, ip=ip, success=False)
        _audit(db, request, action="auth.password.change", result="deny",
               actor_participant_id=principal.participant_id,
               reason="rate_limited" if limited else "invalid_credentials")
        db.commit()
        raise HTTPException(429 if limited else 400, "password change denied")
    if body.current_password == body.new_password:
        raise HTTPException(422, "choose a different password")
    account.password_hash = hasher.hash(body.new_password)
    now = utcnow()
    db.execute(update(AuthSession).where(
        *_active_sessions(principal, now), AuthSession.id != principal.session.id
    ).values(revoked_at=now).execution_options(synchronize_session=False))
    db.execute(update(LoginChallenge).where(
        LoginChallenge.participant_id == principal.participant_id,
        LoginChallenge.consumed_at.is_(None)
    ).values(consumed_at=now))
    _audit(db, request, action="auth.password.change", result="allow",
           actor_participant_id=principal.participant_id)
    db.commit()
    return {"status": "ok"}
