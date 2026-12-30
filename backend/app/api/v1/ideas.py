"""Project ideas API: list, create, view, discuss and record the outcome."""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import (
    Principal, client_ip, enforce_scope, get_db, get_principal, get_settings, require_csrf,
)
from app.config import Settings
from app.core.logging import request_id_var
from app.services import ideas as service, tasks
from app.services.auth import utcnow

router = APIRouter()
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
Category = Annotated[str, StringConstraints(strip_whitespace=True, max_length=64)]
Body = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20000)]
Status = Literal["matured", "accepted", "deferred", "rejected", "discussing"]


class IdeaCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title
    description: str | None = Field(default=None, max_length=20000)
    category: Category | None = None


class IdeaUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    title: Title | None = None
    description: str | None = Field(default=None, max_length=20000)
    category: Category | None = None

    @model_validator(mode="after")
    def _title_not_null(self):
        # Поле title необязательно, но явная передача null запрещена:
        # название — обязательное поле и очистить его через PATCH нельзя.
        if "title" in self.model_fields_set and self.title is None:
            raise ValueError("title must be a non-empty string")
        return self


class IdeaMessageCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    body: Body


class IdeaDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    status: Status
    note: str | None = Field(default=None, max_length=20000)
    linked_task_id: UUID | None = None


def audit_context(request):
    return {"now": utcnow(), "request_id": request_id_var.get(), "ip": client_ip(request)}


@router.get("/projects/{project_id}/ideas")
def read_ideas(
    project_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:read")
    tasks.require_project_access(db, actor_id=principal.participant_id, project_id=project_id)
    return service.list_ideas(db, project_id)


@router.post("/projects/{project_id}/ideas", status_code=201)
def create_idea(
    project_id: UUID, body: IdeaCreate, request: Request,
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
        item = service.create_idea(
            db, actor=principal.participant, project_id=project_id, values=body.model_dump(),
            **audit_context(request),
        )
        payload = {"idea": service.get_idea(db, item.id)["idea"]}
        idem.store(db, guard, status=201, body=payload)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.get("/ideas/{idea_id}")
def read_idea(
    idea_id: UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:read")
    idea = service._idea_row(db, idea_id)
    tasks.require_project_access(db, actor_id=principal.participant_id, project_id=idea.project_id)
    return service.get_idea(db, idea_id)


@router.patch("/ideas/{idea_id}")
def update_idea(
    idea_id: UUID, body: IdeaUpdate, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    values = {field: getattr(body, field) for field in ("title", "description", "category")
              if field in body.model_fields_set}
    item = service.update_idea(
        db, actor=principal.participant, idea_id=idea_id,
        expected_version=body.expected_version, values=values, **audit_context(request),
    )
    result = {"idea": service.get_idea(db, item.id)["idea"]}
    db.commit()
    return result


@router.post("/ideas/{idea_id}/messages", status_code=201)
def create_message(
    idea_id: UUID, body: IdeaMessageCreate, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    item = service.add_message(
        db, actor=principal.participant, idea_id=idea_id, body=body.body, **audit_context(request),
    )
    result = {"message": service.message_view(item, service._names(db, [item.author_id]))}
    db.commit()
    return result


@router.post("/ideas/{idea_id}/decision")
def decide_idea(
    idea_id: UUID, body: IdeaDecision, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
):
    enforce_scope(principal, "tasks:write")
    item = service.decide_idea(
        db, actor=principal.participant, idea_id=idea_id,
        expected_version=body.expected_version, status=body.status,
        note=body.note, linked_task_id=body.linked_task_id, **audit_context(request),
    )
    result = {"idea": service.get_idea(db, item.id)["idea"]}
    db.commit()
    return result
