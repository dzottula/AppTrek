"""Participant administration (instance administrator only)."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.schemas import ParticipantCreateRequest, ParticipantPatchRequest
from app.api.v1.serializers import participant_dict
from app.core.logging import request_id_var
from app.models.participant import Participant
from app.services.audit import record_audit
from app.services.auth import normalize_email, utcnow
from app.services.membership import is_instance_admin
from app.services.participants import (
    archive_participant as archive_participant_service,
    create_human,
    find_account_by_email,
    find_participant_by_handle,
    resolve_handle,
)

router = APIRouter()


def _require_instance_admin(db: Session, principal: Principal) -> None:
    if not is_instance_admin(db, principal.participant_id):
        raise HTTPException(
            status_code=403, detail="instance administrator role required"
        )


def _colleague_id_for(db: Session, participant_id: uuid.UUID) -> uuid.UUID | None:
    from app.models.gateway import Colleague
    return db.scalar(select(Colleague.id).where(Colleague.participant_id == participant_id))


def _audit(db: Session, request: Request, *, action: str, result: str, actor, target) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor,
        target_type="participant",
        target_id=str(target),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


@router.get("/participants")
def list_participants(
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "participants:read")
    _require_instance_admin(db, principal)
    rows = list(db.execute(select(Participant).order_by(Participant.created_at)).scalars())
    from app.models.gateway import Colleague

    links = dict(
        db.execute(
            select(Colleague.participant_id, Colleague.id).where(
                Colleague.participant_id.is_not(None)
            )
        ).all()
    )
    return {
        "participants": [
            participant_dict(p, colleague_id=links.get(p.id)) for p in rows
        ]
    }


@router.post("/participants", status_code=201)
def create_participant(
    body: ParticipantCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "participants:write")
    _require_instance_admin(db, principal)

    email = normalize_email(body.email)
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(status_code=422, detail="invalid email")
    requested_handle = (body.handle or "").strip()
    if (
        requested_handle
        and find_participant_by_handle(db, requested_handle) is not None
    ):
        raise HTTPException(status_code=409, detail="handle already taken")
    if find_account_by_email(db, email) is not None:
        raise HTTPException(status_code=409, detail="email already registered")

    handle = resolve_handle(db, handle=requested_handle, email=email)
    hasher = request.app.state.password_hasher
    participant, _account = create_human(
        db,
        handle=handle,
        display_name=body.display_name,
        email=email,
        password_hash=hasher.hash(body.password),
        now=utcnow(),
    )
    _audit(
        db,
        request,
        action="participant.create",
        result="allow",
        actor=principal.participant_id,
        target=participant.id,
    )
    db.commit()
    return {"participant": participant_dict(participant, colleague_id=_colleague_id_for(db, participant.id))}


@router.patch("/participants/{participant_id}")
def patch_participant(
    participant_id: uuid.UUID,
    body: ParticipantPatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "participants:write")
    _require_instance_admin(db, principal)

    participant = db.get(Participant, participant_id)
    if participant is None:
        raise HTTPException(status_code=404, detail="participant not found")

    from app.models.gateway import Colleague
    from app.services import colleague_lifecycle

    if body.archived is True:
        archive_participant_service(
            db,
            participant=participant,
            actor_id=principal.participant_id,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
    elif body.archived is False:
        # Canonical lock order Colleague -> Participant: lock the colleague
        # card (if any) before the participant row is changed.
        db.execute(
            select(Colleague)
            .where(Colleague.participant_id == participant.id)
            .with_for_update()
        ).scalar_one_or_none()
        db.refresh(participant, with_for_update=True)
        participant.archived_at = None
        # DOG-01: restoring a participant restores its linked colleague as
        # active as well; old assignments and revoked tokens stay gone.
        colleague_lifecycle.on_participant_restored(db, participant.id)
    if body.display_name is not None:
        participant.display_name = body.display_name
    _audit(
        db,
        request,
        action="participant.update",
        result="allow",
        actor=principal.participant_id,
        target=participant.id,
    )
    db.commit()
    return {"participant": participant_dict(participant, colleague_id=_colleague_id_for(db, participant.id))}


@router.post("/participants/{participant_id}/archive")
def archive_participant(
    participant_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "participants:write")
    _require_instance_admin(db, principal)

    participant = db.get(Participant, participant_id)
    if participant is None:
        raise HTTPException(status_code=404, detail="participant not found")
    archive_participant_service(
        db,
        participant=participant,
        actor_id=principal.participant_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    _audit(
        db,
        request,
        action="participant.archive",
        result="allow",
        actor=principal.participant_id,
        target=participant.id,
    )
    db.commit()
    return {"participant": participant_dict(participant, colleague_id=_colleague_id_for(db, participant.id))}
