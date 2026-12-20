"""Instance membership management (instance administrators only)."""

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
from app.api.v1.schemas import MembershipUpsertRequest
from app.api.v1.serializers import membership_dict
from app.core.logging import request_id_var
from app.models.membership import Membership
from app.models.participant import Participant
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.membership import (
    INSTANCE_ROLES,
    archive_membership,
    is_instance_admin,
    upsert_membership,
)

router = APIRouter()


def _require_instance_admin(db: Session, principal: Principal) -> None:
    if not is_instance_admin(db, principal.participant_id):
        raise HTTPException(
            status_code=403, detail="instance administrator role required"
        )


def _audit(
    db: Session,
    request: Request,
    *,
    action: str,
    result: str,
    actor,
    target,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor,
        target_type="membership",
        target_id=str(target),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


@router.get("/instance/members")
def list_instance_members(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "instance:members:read")
    _require_instance_admin(db, principal)
    rows = db.execute(
        select(Membership).where(
            Membership.scope_kind == "instance",
            Membership.scope_id.is_(None),
            Membership.archived_at.is_(None),
        )
    ).scalars()
    return {"members": [membership_dict(m) for m in rows]}


@router.post("/instance/members", status_code=201)
def add_instance_member(
    body: MembershipUpsertRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "instance:members:write")
    _require_instance_admin(db, principal)
    if body.role not in INSTANCE_ROLES:
        raise HTTPException(status_code=422, detail="invalid instance role")

    participant = db.get(Participant, body.participant_id)
    if participant is None:
        raise HTTPException(status_code=404, detail="participant not found")
    if participant.archived_at is not None:
        raise HTTPException(status_code=400, detail="participant is archived")

    membership = upsert_membership(
        db,
        participant_id=body.participant_id,
        scope_kind="instance",
        scope_id=None,
        role=body.role,
        now=utcnow(),
    )
    _audit(
        db,
        request,
        action="instance.member.upsert",
        result="allow",
        actor=principal.participant_id,
        target=membership.participant_id,
    )
    db.commit()
    return {"member": membership_dict(membership)}


@router.delete("/instance/members/{participant_id}")
def remove_instance_member(
    participant_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "instance:members:write")
    _require_instance_admin(db, principal)
    membership = archive_membership(
        db,
        participant_id=participant_id,
        scope_kind="instance",
        scope_id=None,
        now=utcnow(),
    )
    if membership is None:
        raise HTTPException(status_code=404, detail="membership not found")
    _audit(
        db,
        request,
        action="instance.member.archive",
        result="allow",
        actor=principal.participant_id,
        target=participant_id,
    )
    db.commit()
    return {"status": "ok"}
