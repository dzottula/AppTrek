"""Instance administrator stop switches API (ТЗ-02 C1)."""

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.schemas import ResumeRequest, StopRequest
from app.core.logging import request_id_var
from app.services import admin as service
from app.services.auth import utcnow
from app.services.membership import is_instance_admin

router = APIRouter()


def _require_instance_admin(db: Session, principal: Principal) -> None:
    if not is_instance_admin(db, principal.participant_id):
        raise HTTPException(
            status_code=403, detail="instance administrator role required"
        )


@router.post("/admin/stop")
def stop(
    body: StopRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "admin:stop")
    _require_instance_admin(db, principal)
    state = service.stop(
        db,
        actor=principal.participant,
        scope=body.scope,
        target_id=body.id,
        reason=body.reason,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"stop_state": state}


@router.post("/admin/resume")
def resume(
    body: ResumeRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "admin:stop")
    _require_instance_admin(db, principal)
    state = service.resume(
        db,
        actor=principal.participant,
        scope=body.scope,
        target_id=body.id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"stop_state": state}


@router.get("/admin/stop-state")
def stop_state(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "admin:stop")
    _require_instance_admin(db, principal)
    return {"stop_state": service.stop_state(db)}
