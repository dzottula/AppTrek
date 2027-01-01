"""Project-scoped task structure and activity API."""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import (
    Principal, client_ip, enforce_scope, get_db, get_principal, get_settings, require_csrf,
)
from app.api.v1.serializers import task_dict
from app.api.v1.management_chat import session_actor
from app.config import Settings
from app.core.logging import request_id_var
from app.models.project import Project
from app.services import manual_handoff, project_activity, task_structure as service, tasks
from app.services.auth import utcnow

router = APIRouter()
Code = Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, max_length=16)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
DirectionState = Literal["active", "paused", "archived"]


class DirectionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: Code
    name: Name
    description: str | None = Field(default=None, max_length=20000)
    origin_task_id: UUID | None = None


class DirectionUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    name: Name
    description: str | None = Field(default=None, max_length=20000)
    state: DirectionState


class MoveTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    direction_id: UUID | None
    parent_task_id: UUID | None
    move_subtree: bool = False


class ChangeLink(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    target_task_id: UUID
    kind: Literal["dependency", "continuation", "related"]
    remove: bool = False


class ManualHandoff(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=1)
    assignment_id: UUID
    spec_revision_id: UUID


def audit_context(request):
    return {"now": utcnow(), "request_id": request_id_var.get(), "ip": client_ip(request)}


@router.get("/projects/{project_id}/task-structure")
def read_structure(
    project_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:read")
    tasks.require_project_access(db, actor_id=principal.participant_id, project_id=project_id)
    return service.project_structure(
        db, project_id, principal.participant_id if principal.auth_kind == "session" else None,
    )


@router.get("/projects/{project_id}/activity")
def read_activity(
    project_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:read")
    tasks.require_project_access(db, actor_id=principal.participant_id, project_id=project_id)
    project = db.get(Project, project_id)
    show_plan = principal.auth_kind == "session" and principal.participant_id in (
        project.owner_participant_id, project.lead_id,
    )
    return {"events": project_activity.project_activity(db, project_id, show_plan)}


@router.get("/tasks/{task_id}/execution")
def read_execution(
    task_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:read")
    task, _ = tasks.get_task_for_actor(db, actor=principal.participant, task_id=task_id)
    return project_activity.execution(db, task, utcnow(), show_blocker_details=principal.auth_kind == "session")


@router.get("/tasks/{task_id}/assignment-package")
def read_assignment_package(
    task_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    session_actor(principal)
    return manual_handoff.package(db, principal.participant, task_id)


@router.post("/tasks/{task_id}/assignment-package/delivery")
def confirm_assignment_delivery(
    task_id: UUID, body: ManualHandoff, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    session_actor(principal)
    event = manual_handoff.confirm(
        db, actor=principal.participant, task_id=task_id, **body.model_dump(), **audit_context(request),
    )
    db.commit()
    return {"event_id": str(event.id)}


@router.post("/projects/{project_id}/directions", status_code=201)
def create_direction(
    project_id: UUID, body: DirectionCreate, request: Request,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
):
    enforce_scope(principal, "tasks:write")
    tasks.require_project_access(db, actor_id=principal.participant_id, project_id=project_id)
    guard, replay = idem.begin(
        db, principal=principal, request=request, key=idempotency_key, body=body,
        ttl_hours=settings.idempotency_ttl_hours,
    )
    if replay is not None:
        db.commit()
        return JSONResponse(status_code=replay["status"], content=replay["body"])
    try:
        item = service.save_direction(
            db, actor=principal.participant, project_id=project_id,
            values=body.model_dump(), **audit_context(request),
        )
        payload = {"direction": service.direction_view(item)}
        idem.store(db, guard, status=201, body=payload)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.patch("/projects/{project_id}/directions/{direction_id}")
def update_direction(
    project_id: UUID, direction_id: UUID, body: DirectionUpdate, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    item = service.save_direction(
        db, actor=principal.participant, project_id=project_id, direction_id=direction_id,
        expected_version=body.expected_version, values=body.model_dump(exclude={"expected_version"}),
        **audit_context(request),
    )
    result = {"direction": service.direction_view(item)}
    db.commit()
    return result


@router.patch("/tasks/{task_id}/structure")
def move_task(
    task_id: UUID, body: MoveTask, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    task = service.move_task(db, actor=principal.participant, task_id=task_id,
                             **body.model_dump(), **audit_context(request))
    result = {"task": task_dict(task)}
    db.commit()
    return result


@router.post("/tasks/{task_id}/links")
def update_link(
    task_id: UUID, body: ChangeLink, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    task = service.change_link(db, actor=principal.participant, task_id=task_id,
                               **body.model_dump(), **audit_context(request))
    result = {"task": task_dict(task)}
    db.commit()
    return result
