"""Scoped API tokens for the current user.

Tokens are managed from an authenticated browser session. The raw token is
returned exactly once; only its SHA-256 digest is stored.
"""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    get_db,
    require_csrf,
    require_session,
)
from app.api.v1.schemas import TokenCreateRequest
from app.core.logging import request_id_var
from app.models.auth import ApiToken
from app.security.tokens import generate_token, hash_token
from app.services.audit import record_audit
from app.services.auth import ALL_SCOPES, utcnow

router = APIRouter()


def _token_dict(token: ApiToken) -> dict:
    return {
        "id": str(token.id),
        "name": token.name,
        "scopes": list(token.scopes or []),
        "created_at": token.created_at.isoformat() if token.created_at else None,
        "last_used_at": token.last_used_at.isoformat() if token.last_used_at else None,
        "expires_at": token.expires_at.isoformat() if token.expires_at else None,
        "revoked_at": token.revoked_at.isoformat() if token.revoked_at else None,
    }


@router.get("/tokens")
def list_tokens(
    principal: Principal = Depends(require_session),
    db: Session = Depends(get_db),
) -> dict:
    rows = db.execute(
        select(ApiToken)
        .where(ApiToken.participant_id == principal.participant_id)
        .order_by(ApiToken.created_at)
    ).scalars()
    return {"tokens": [_token_dict(t) for t in rows]}


@router.post("/tokens", status_code=201)
def create_token(
    body: TokenCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    if principal.auth_kind != "session":
        raise HTTPException(
            status_code=403, detail="tokens can only be created from a user session"
        )
    unknown = sorted(set(body.scopes) - ALL_SCOPES)
    if unknown:
        raise HTTPException(
            status_code=422, detail=f"unknown scopes: {', '.join(unknown)}"
        )

    now = utcnow()
    raw_token = generate_token("at_")
    token = ApiToken(
        id=uuid.uuid4(),
        participant_id=principal.participant_id,
        name=body.name,
        token_hash=hash_token(raw_token),
        scopes=list(body.scopes),
        created_at=now,
        expires_at=(
            now + timedelta(days=body.expires_in_days)
            if body.expires_in_days
            else None
        ),
    )
    db.add(token)
    record_audit(
        db,
        action="token.create",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="api_token",
        target_id=str(token.id),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    payload = _token_dict(token)
    payload["token"] = raw_token
    return payload


@router.delete("/tokens/{token_id}")
def revoke_token(
    token_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    if principal.auth_kind != "session":
        raise HTTPException(
            status_code=403, detail="tokens can only be revoked from a user session"
        )
    token = db.get(ApiToken, token_id)
    if token is None or token.participant_id != principal.participant_id:
        raise HTTPException(status_code=404, detail="token not found")
    if token.revoked_at is None:
        token.revoked_at = utcnow()
    record_audit(
        db,
        action="token.revoke",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="api_token",
        target_id=str(token.id),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"status": "ok"}
