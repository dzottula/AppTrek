"""Pulse vote API (ТЗ-02 C1)."""

import uuid

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.schemas import VoteCreateRequest
from app.api.v1.serializers import vote_dict
from app.config import Settings, get_settings
from app.core.logging import request_id_var
from app.services import votes as service
from app.services.auth import utcnow

router = APIRouter()


@router.get("/tasks/{task_id}/votes")
def list_votes(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "votes:read")
    rows, total = service.list_votes(
        db, actor=principal.participant, task_id=task_id
    )
    return {
        "votes": [vote_dict(vote, participant) for vote, participant in rows],
        "total_weight": total,
    }


@router.post("/tasks/{task_id}/votes")
def cast_vote(
    task_id: uuid.UUID,
    body: VoteCreateRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "votes:write")
    guard, replay = idem.begin(
        db,
        principal=principal,
        request=request,
        key=idempotency_key,
        body=body,
        ttl_hours=settings.idempotency_ttl_hours,
    )
    if replay is not None:
        db.commit()
        return JSONResponse(
            status_code=replay["status"], content=replay["body"]
        )
    try:
        vote, created = service.cast_vote(
            db,
            actor=principal.participant,
            task_id=task_id,
            weight=body.weight,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        payload = {
            "vote": vote_dict(vote, principal.participant),
            "created": created,
        }
        idem.store(db, guard, status=200, body=payload)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.delete("/tasks/{task_id}/votes")
def remove_vote(
    task_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "votes:write")
    service.remove_vote(
        db,
        actor=principal.participant,
        task_id=task_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"deleted": True}
