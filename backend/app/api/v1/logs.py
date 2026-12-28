"""Read-only, scope-filtered projections. Never serialize a source row wholesale."""
import csv
import io
import json
import uuid
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import String, and_, cast, func, literal, or_, select, tuple_, union_all
from sqlalchemy.orm import Session

from app.api.deps import Principal, enforce_scope, get_db, get_principal, require_csrf
from app.models.audit import AuditEvent as A
from app.models.colleague_runtime import ColleagueRun as C
from app.models.collab import Discussion
from app.models.diagnostics import Observation as O
from app.models.gateway import ChatPlan, ModelRun as M
from app.models.membership import Membership
from app.models.task import Task
from app.models.work import TaskEvent as T
from app.services.audit import record_audit
from app.services.management_chat import visible_project_ids
from app.services.membership import is_instance_admin
from app.services.collab import READ_ROLES

router = APIRouter()


class Filters(BaseModel):
    tab: Literal["models", "auth", "audit", "system", "events"] = "models"
    project: uuid.UUID | None = None
    operation: uuid.UUID | None = None
    message: uuid.UUID | None = None
    query: str = Field("", max_length=128)
    source: str = Field("", max_length=20)
    stage: str = Field("", max_length=80)
    code: str = Field("", max_length=80)
    provider: uuid.UUID | None = None
    colleague: uuid.UUID | None = None
    task: uuid.UUID | None = None
    model: str = Field("", max_length=255)
    result: str = Field("", max_length=24)
    start: datetime | None = None
    end: datetime | None = None
    cursor: str | None = Field(None, max_length=100)
    limit: int = Field(50, ge=1, le=200)


def _row(source, key, at, operation, project, stage, outcome, code=None, **fields):
    pairs = [part for name, value in fields.items() for part in (name, value)]
    return select(literal(source).label("source"), key.label("id"), at.label("at"),
                  operation.label("operation"), project.label("project"),
                  cast(stage, String).label("stage"), cast(outcome, String).label("outcome"),
                  cast(code, String).label("code"),
                  func.jsonb_strip_nulls(func.jsonb_build_object(*pairs)).label("data"))


def _sources(db, principal, tab):
    if principal.auth_kind != "session":
        raise HTTPException(403, "interactive session required")
    actor = principal.participant_id
    admin = is_instance_admin(db, actor)
    projects = select(Membership.scope_id).where(
        Membership.participant_id == actor, Membership.archived_at.is_(None),
        Membership.scope_kind == "project", Membership.role.in_(READ_ROLES))
    owned = projects.where(Membership.role == "owner")
    if tab == "events":
        enforce_scope(principal, "tasks:read")
        yield _row("task", T.id, T.at, T.id, Task.project_id, T.command, T.to_state,
                   task=T.task_id, actor=T.actor_participant_id, previous=T.from_state
                   ).join_from(T, Task, T.task_id == Task.id).where(Task.project_id.in_(projects))
        yield _row("project", A.id, A.occurred_at, A.id, A.project_id, A.action, A.result,
                   actor=A.actor_participant_id).where(A.project_id.in_(owned),
                                                       A.action.like("project.%"))
        return
    if tab == "audit":
        visible = or_(A.actor_participant_id == actor, A.project_id.in_(owned))
        if admin:
            visible = or_(visible, and_(A.project_id.is_(None),
                          A.target_type.in_(["model_provider", "model_gateway", "installation"])))
        yield _row("audit", A.id, A.occurred_at, A.id, A.project_id, A.action, A.result,
                   actor=A.actor_participant_id, target=A.target_type,
                   request=func.substring(A.request_id, "^[a-fA-F0-9-]{36}$"),
                   reason=func.substring(A.reason, "^[a-z][a-z0-9_]{0,63}$")).where(
            visible, or_(A.project_id.is_(None), A.project_id.in_(projects)),
            or_(~A.action.like("chatgpt.%"), A.actor_participant_id == actor),
            or_(~A.action.like("management.%"),
                and_(principal.auth_kind == "session", A.project_id.in_(visible_project_ids(actor)))))
        return
    if tab == "system" and not admin:
        raise HTTPException(403, "instance administrator required")
    trace = _row("trace", O.id, O.at, O.operation_id, O.project_id, O.stage, O.outcome,
                 O.code, provider=O.provider_id, run=O.model_run_id,
                 ms=O.duration_ms, http=O.http_status).where(O.source == tab)
    if tab == "system":
        yield trace.where(O.project_id.is_(None), O.owner_id.is_(None))
        return
    if tab == "auth":
        yield trace.where(O.owner_id == actor, O.project_id.in_(owned))
        yield _row("login", A.id, A.occurred_at, A.id, A.project_id, A.action, A.result
                   ).where(A.actor_participant_id == actor, A.action.like("auth.%"),
                           A.project_id.is_(None))
        return
    enforce_scope(principal, "runs:read")
    other_plans = select(ChatPlan.provider_id).where(ChatPlan.owner_id != actor)
    visible_runs = select(C.id).where(C.project_id.in_(projects),
        C.discussion_id.in_(select(Discussion.id).where(Discussion.kind == "ordinary")),
        ~C.colleague_id.in_(select(ChatPlan.colleague_id).where(ChatPlan.owner_id != actor)))
    yield trace.where(or_(and_(O.project_id.is_(None), O.owner_id == actor,
                               O.stage == "provider_test", admin),
                          and_(O.project_id.in_(projects), O.operation_id.in_(visible_runs),
                               or_(O.owner_id.is_(None), O.owner_id == actor))))
    yield _row("turn", C.id, C.updated_at, C.id, C.project_id, literal("turn"),
               C.status, C.error_code, colleague=C.colleague_id, provider=C.provider_id,
               model=C.requested_model_id, message=C.trigger_message_id, discussion=C.discussion_id,
               response=C.response_message_id, queued=C.created_at, steps=C.steps
               ).where(C.id.in_(visible_runs))
    # A model result can exist even if publication rolled back.
    relation = select(O.operation_id).where(O.model_run_id == M.id,
        O.project_id == M.project_id, O.operation_id.in_(visible_runs)).limit(1).scalar_subquery()
    yield _row("model", M.id, M.created_at, func.coalesce(relation, M.id), M.project_id,
               M.purpose, M.status, M.error_code, provider=M.provider_id, colleague=M.colleague_id,
               model=M.requested_model_id, actual=M.actual_model_id, ms=M.latency_ms,
               input=M.prompt_tokens, output=M.completion_tokens, cost=cast(M.cost_amount, String),
               currency=M.currency, unknown=M.cost_unknown, revision=M.config_revision_id
               ).where(or_(M.project_id.in_(projects),
                            and_(admin, M.project_id.is_(None), M.colleague_id.is_(None))),
                       M.management_run_id.is_(None), ~M.provider_id.in_(other_plans))


def _read(db, principal, filters, limit):
    rows = union_all(*_sources(db, principal, filters.tab)).subquery()
    c = rows.c
    stmt = select(rows)
    if filters.project:
        stmt = stmt.where(c.project == filters.project)
    if filters.operation:
        stmt = stmt.where(c.operation == filters.operation)
    if filters.message and filters.tab != "models":
        raise HTTPException(422, "message filter requires models")
    if filters.message:
        stmt = stmt.where(c.operation.in_(select(C.id).where(
            C.trigger_message_id == filters.message, C.project_id == c.project)))
    if filters.start:
        stmt = stmt.where(c.at >= filters.start)
    if filters.end:
        stmt = stmt.where(c.at <= filters.end)
    if filters.result:
        groups = {"errors": ["error", "failed", "blocked", "timeout", "deny"],
                  "active": ["running", "queued"]}
        stmt = stmt.where(c.outcome.in_(groups.get(filters.result, [filters.result])))
        if filters.result == "active":
            stmt = stmt.where(c.source == "turn")
    for key in ("source", "stage", "code"):
        value = getattr(filters, key)
        if value:
            stmt = stmt.where(c[key] == value)
    for key in ("provider", "colleague", "task", "model"):
        value = getattr(filters, key)
        if value:
            stmt = stmt.where(c.data.op("->>")(key) == str(value))
    if filters.query.strip():
        stmt = stmt.where(func.lower(func.concat_ws(" ", c.source, c.stage, c.code, c.id,
            c.operation, c.project, cast(c.data, String))).contains(filters.query.strip().lower(),
                                                                 autoescape=True))
    if filters.cursor:
        try:
            at, key, source = filters.cursor.split("|")
            point = (datetime.fromisoformat(at), uuid.UUID(key), source)
        except ValueError:
            raise HTTPException(422, "invalid cursor") from None
        stmt = stmt.where(tuple_(c.at, c.id, c.source) < point)
    result = db.execute(stmt.order_by(c.at.desc(), c.id.desc(), c.source.desc())
                         .limit(limit + 1)).mappings().all()
    cursor = None
    if len(result) > limit:
        last = result[limit - 1]
        cursor = f"{last.at.isoformat()}|{last.id}|{last.source}"
    return {"items": [dict(row) for row in result[:limit]], "cursor": cursor}


@router.get("/logs")
def logs(response: Response, filters: Filters = Depends(),
         principal: Principal = Depends(get_principal), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "no-store"
    return _read(db, principal, filters, filters.limit)


@router.post("/logs/export")
def export(filters: Filters, format: Literal["csv", "json"] = "json",
           principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    result = _read(db, principal, filters.model_copy(update={"cursor": None}), 500)
    items = result["items"]
    truncated = bool(result["cursor"])
    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["source", "id", "at", "operation", "project", "stage",
                         "outcome", "code", "data", "truncated"])
        for row in items:
            values = [json.dumps(v, ensure_ascii=False) if isinstance(v, dict)
                      else str(v or "") for v in row.values()]
            writer.writerow([("'" + v if v.lstrip().startswith(("=", "+", "-", "@")) else v)
                             for v in values] + [truncated])
        content = output.getvalue()
    else:
        content = json.dumps({"items": items, "truncated": truncated},
                             default=str, ensure_ascii=False)
    record_audit(db, action="logs.export", actor_participant_id=principal.participant_id,
                 result="allow", details={"count": len(items), "tab": filters.tab})
    db.commit()
    return Response(content, media_type="text/csv" if format == "csv" else "application/json",
                    headers={"Cache-Control": "no-store", "X-Export-Count": str(len(items)),
                             "X-Export-Truncated": str(truncated).lower()})
