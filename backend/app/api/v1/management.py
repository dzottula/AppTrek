"""Session-only management settings for project members."""
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Header, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import Principal, client_ip, get_db, get_principal, get_settings, require_csrf
from app.config import Settings
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.services import management, project_lead
from app.services.audit import record_audit
from app.services.projects import get_project_for_member

router = APIRouter(prefix="/projects/{project_id}/management")


class ManagementSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    advisor_id: uuid.UUID | None
    advisor_version: int = Field(ge=0, strict=True)
    policy_version: int = Field(ge=0, strict=True)
    lead_version: int = Field(ge=0, strict=True)
    mode: Literal["a1", "a2", "a3"]


class ManagementState(ManagementSettings):
    lead_id: uuid.UUID | None
    effective_autonomy: Literal["a0", "a1", "a2", "a3"]
    can_configure: bool
    blockers: list[str]


@router.get("/state", response_model=ManagementState)
def read_state(project_id: uuid.UUID, principal: Principal = Depends(get_principal),
               db: Session = Depends(get_db)):
    if principal.auth_kind != "session":
        project_lead.deny("session_required")
    project, member = get_project_for_member(db, actor=principal.participant, project_id=project_id)
    return management.state(db, project, principal.participant, member)


@router.put("/settings", response_model=ManagementState)
def update_settings(project_id: uuid.UUID, body: ManagementSettings, request: Request,
                    key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                    settings: Settings = Depends(get_settings)):
    if principal.auth_kind != "session":
        project_lead.deny("session_required")
    actor = principal.participant
    get_project_for_member(db, actor=actor, project_id=project_id)
    audit = dict(action="project.management.configure", actor_participant_id=actor.id,
                 project_id=project_id, target_type="project", target_id=str(project_id),
                 request_id=request_id_var.get(), ip=client_ip(request))
    try:
        project, member = management.authorize_change(db, project_id, actor)
        guard, replay = idem.begin(db, principal=principal, request=request, key=key,
                                   body=body, ttl_hours=settings.idempotency_ttl_hours)
        if replay is not None:
            db.commit()
            return replay["body"]
        before = management.state(db, project, actor, member)
        management.configure(db, project, actor, body)
        after = management.state(db, project, actor, member)
        record_audit(db, **audit, result="allow", details={"before": before, "after": after})
        if before != after:
            management.notify_change(db, project)
        idem.store(db, guard, status=200, body=after)
        db.commit()
        return after
    except DomainError as exc:
        db.rollback()
        record_audit(db, **audit, result="deny", reason=exc.reason_code)
        db.commit()
        raise
