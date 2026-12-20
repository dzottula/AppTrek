"""FastAPI dependencies: database session, authentication and CSRF."""

import ipaddress
import uuid
from dataclasses import dataclass, field

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.models.auth import ApiToken, AuthSession
from app.models.participant import Participant
from app.security.tokens import (
    constant_time_equal,
    csrf_token_for,
    hash_token,
    scoped_token_hashes,
)
from app.services.auth import ALL_SCOPES, utcnow


def get_db(request: Request):
    session_factory = request.app.state.sessionmaker
    db: Session = session_factory()
    try:
        yield db
    finally:
        db.close()


def get_settings(request: Request) -> Settings:
    return request.app.state.settings


def _trusted_proxy(host: str, settings: Settings) -> bool:
    """True when ``host`` is explicitly configured as a trusted proxy.

    The literal ``testclient`` is accepted for the in-process TestClient, whose
    synthetic peer is not an IP address.
    """

    if not host or not settings.trust_forwarded_for:
        return False
    if host == "testclient":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    for entry in settings.trusted_proxies.split(","):
        entry = entry.strip()
        if not entry:
            continue
        try:
            if address in ipaddress.ip_network(entry, strict=False):
                return True
        except ValueError:
            continue
    return False


def client_ip(request: Request) -> str:
    settings: Settings = request.app.state.settings
    peer = request.client.host if request.client else "unknown"
    if _trusted_proxy(peer, settings):
        forwarded = request.headers.get("X-Forwarded-For")
        if forwarded:
            # The last entry is the address observed by the trusted proxy.
            return forwarded.split(",")[-1].strip()[:64]
    return peer[:64]


@dataclass
class Principal:
    participant: Participant
    auth_kind: str  # "session" or "bearer"
    session: AuthSession | None = None
    token: ApiToken | None = None
    scopes: frozenset[str] = field(default_factory=frozenset)

    @property
    def participant_id(self) -> uuid.UUID:
        return self.participant.id


def _unauthorized() -> HTTPException:
    return HTTPException(status_code=401, detail="authentication required")


def get_principal(
    request: Request,
    db: Session = Depends(get_db),
) -> Principal:
    settings: Settings = request.app.state.settings
    now = utcnow()

    # An explicit bearer credential takes precedence over an ambient cookie.
    authorization = request.headers.get("Authorization", "")
    if authorization.lower().startswith("bearer "):
        raw_token = authorization[7:].strip()
        token = db.execute(
            select(ApiToken)
            .where(
                ApiToken.token_hash.in_(scoped_token_hashes(raw_token, settings))
            )
            .limit(1)
        ).scalar_one_or_none()
        if (
            token is None
            or token.revoked_at is not None
            or (token.expires_at is not None and token.expires_at <= now)
        ):
            raise _unauthorized()
        participant = db.get(Participant, token.participant_id)
        if participant is None or participant.archived_at is not None:
            raise _unauthorized()
        token.last_used_at = now
        db.commit()
        return Principal(
            participant=participant,
            auth_kind="bearer",
            token=token,
            scopes=frozenset(token.scopes or []),
        )

    raw_session = request.cookies.get(settings.session_cookie_name)
    if raw_session:
        session = db.execute(
            select(AuthSession).where(
                AuthSession.token_hash == hash_token(raw_session)
            )
        ).scalar_one_or_none()
        if (
            session is None
            or session.revoked_at is not None
            or session.expires_at <= now
        ):
            raise _unauthorized()
        participant = db.get(Participant, session.participant_id)
        if participant is None or participant.archived_at is not None:
            raise _unauthorized()
        session.last_seen_at = now
        db.commit()
        return Principal(
            participant=participant,
            auth_kind="session",
            session=session,
            scopes=ALL_SCOPES,
        )

    raise _unauthorized()


def require_csrf(
    request: Request,
    principal: Principal = Depends(get_principal),
) -> Principal:
    """Enforce the CSRF header on unsafe requests authenticated by cookie.

    Bearer-token requests do not rely on ambient cookies and are exempt.
    A session created before an ``APP_SECRET_KEY`` rotation keeps the hash of
    the CSRF token derived with the former key, while ``/auth/me`` discloses
    the token derived from the current key and the raw session cookie; that
    token is accepted as well so rotation does not break live sessions.
    """

    if principal.auth_kind != "session":
        return principal
    header = request.headers.get("X-CSRF-Token")
    if not header:
        raise HTTPException(status_code=403, detail="csrf token missing")
    if constant_time_equal(
        hash_token(header), principal.session.csrf_secret_hash
    ):
        return principal
    settings: Settings = request.app.state.settings
    raw_session = request.cookies.get(settings.session_cookie_name)
    if raw_session and constant_time_equal(
        header, csrf_token_for(settings.app_secret_key, raw_session)
    ):
        return principal
    raise HTTPException(status_code=403, detail="csrf token invalid")


def require_session(
    principal: Principal = Depends(get_principal),
) -> Principal:
    if principal.auth_kind != "session":
        raise HTTPException(
            status_code=403, detail="this action requires a user session"
        )
    return principal


def enforce_scope(principal: Principal, scope: str) -> None:
    """Bearer tokens must carry the required scope; sessions are unrestricted."""

    if principal.auth_kind == "session":
        return
    if scope not in principal.scopes:
        raise HTTPException(
            status_code=403, detail=f"token is missing scope '{scope}'"
        )
