"""The active owner and project lead share a single protected channel."""
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import idempotency
from app.api.deps import Principal, get_db, get_principal, get_settings, require_csrf
from app.api.v1.serializers import message_dict, model_run_dict
from app.config import Settings
from app.models.collab import Message
from app.models.colleague_runtime import ColleagueRun
from app.models.participant import Participant
from app.models.pipeline import Job
from app.policy.engine import evaluate
from app.services import management_chat as chat
from app.services.audit import record_audit

router = APIRouter(prefix="/projects/{project_id}/management/channel")


class PostMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30000)]
    intent: Literal["note", "request_reply", "reply"]
    lead_version: int
    run_id: uuid.UUID | None = None


class TurnControl(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: uuid.UUID | None


def session_actor(principal):
    if principal.auth_kind != "session":
        chat.deny("session_required", 403)
    return principal.participant_id


def project_messages(db, messages):
    authors = dict(db.execute(select(Participant.id, Participant.display_name).where(
        Participant.id.in_({message.author_participant_id for message in messages})
    )).all()) if messages else {}
    return [{**message_dict(message), "author_name": authors.get(message.author_participant_id)}
            for message in messages]


def turn_state(db, project, run):
    job = db.get(Job, run.management_job_id) if run.management_job_id else None
    status, reason = run.status, run.error_code
    if status in chat.ACTIVE:
        if run.lead_version != project.lead_version:
            status, reason = "blocked", "stale_assignment"
        elif job is None:
            status = "waiting_for_lead"
        elif job.status == "failed":
            status, reason = "blocked", "worker_interrupted"
    result = chat.saved_result(db, run)
    usage = model_run_dict(result) if result else None
    if usage:
        usage = {k: usage[k] for k in (
            "id", "status", "prompt_tokens", "completion_tokens", "cost_amount",
            "currency", "latency_ms", "cost_unknown", "error_code")}
    return {"id": str(run.id), "generation": str(run.management_job_id) if run.management_job_id else None,
            "status": status,
            "reason": reason, "usage": usage,
            "can_resume": status == "blocked" and run.lead_version == project.lead_version
            and reason not in ("stale_assignment", "config_changed", "stale_owner_request")
            and (run.dispatch_at is None or bool(result and result.management_answer))
            and run.management_job_id is not None}


@router.get("")
def read_channel(project_id: uuid.UUID, before: int | None = Query(None, ge=1),
                 principal: Principal = Depends(get_principal), db: Session = Depends(get_db)):
    actor = session_actor(principal)
    project, owner = chat.access(db, project_id, actor)
    thread = chat.channel(db, project_id)
    messages, latest = [], None
    if thread:
        stmt = select(Message).where(Message.discussion_id == thread.id, Message.hidden_at.is_(None))
        if before is not None:
            stmt = stmt.where(Message.number < before)
        messages = list(db.scalars(stmt.order_by(Message.number.desc()).limit(51)))
        latest = db.scalar(select(ColleagueRun).where(ColleagueRun.discussion_id == thread.id)
                           .order_by(ColleagueRun.created_at.desc(), ColleagueRun.id.desc()).limit(1))
    return {"id": str(thread.id) if thread else None,
            "lead_version": project.lead_version, "owner": owner,
            "lead_id": project.lead_id, "is_lead": actor == project.lead_id,
            "active": project.status == "active",
            "messages": project_messages(db, messages[:50][::-1]),
            "before": messages[49].number if len(messages) > 50 else None,
            "turn": turn_state(db, project, latest) if latest else None}


@router.post("")
def open_channel(project_id: uuid.UUID, principal: Principal = Depends(require_csrf),
                 db: Session = Depends(get_db)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor, lock=True)
    thread = chat.open_channel(db, project, actor)
    result = {"id": str(thread.id)}
    db.commit()
    return result


@router.post("/messages", status_code=201)
def send(project_id: uuid.UUID, body: PostMessage, request: Request,
         key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
         principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
         settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, owner = chat.access(db, project_id, actor, lock=True)
    if body.intent == "request_reply" and not owner:
        chat.deny("management_owner_required", 403)
    if body.intent == "request_reply" and project.lead_id == actor:
        chat.deny("lead_required")
    if project.status != "active" or body.lead_version != project.lead_version:
        chat.deny("stale_assignment")
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        return replay["body"]
    thread = chat.open_channel(db, project, actor)
    current = chat.current_run(db, thread)
    if current and turn_state(db, project, current)["status"] == "blocked":
        current.status, current.error_code = "blocked", turn_state(db, project, current)["reason"]
        current = None
    if body.intent == "reply":
        if (actor != project.lead_id or principal.participant.kind != "human"
                or current is None or current.id != body.run_id or current.management_job_id):
            chat.deny("invalid_reply")
        chat.check_turn(db, project, current)
    if body.intent == "request_reply":
        if current:
            chat.deny("turn_active")
        result = evaluate(db, action="management.chat_request",
                          participant=principal.participant, project_id=project_id)
        if result.decision != "allow":
            chat.deny(result.reason_code)
    message = chat.append(db, thread, actor, body.body)
    if body.intent == "request_reply":
        current = chat.schedule(db, project, thread, message, settings)
    elif body.intent == "reply":
        current.response_message_id = message.id
        current.status = "completed"
    result = {"message": project_messages(db, [message])[0], "turn": turn_state(db, project, current) if current else None}
    idempotency.store(db, guard, status=201, body=result)
    db.commit()
    return result


@router.post("/turns/{run_id}/{command}")
def control(project_id: uuid.UUID, run_id: uuid.UUID, command: Literal["stop", "resume"],
            body: TurnControl,
            principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
            settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor, lock=True, owner=True)
    thread = chat.channel(db, project_id)
    run = db.scalar(select(ColleagueRun).where(
        ColleagueRun.id == run_id, ColleagueRun.discussion_id == thread.id
    ).with_for_update()) if thread else None
    if run is None:
        chat.deny("not_found", 404)
    state = turn_state(db, project, run)
    if body.generation != run.management_job_id:
        chat.deny("stale_turn_generation")
    if command == "stop" and state["status"] in (*chat.ACTIVE, "waiting_for_lead"):
        run.status, run.error_code = "blocked", "turn_stopped"
    if command == "resume":
        if state["status"] in chat.ACTIVE and run.error_code is None:
            return state
        current = chat.current_run(db, thread)
        latest = db.scalar(select(ColleagueRun.id).where(ColleagueRun.discussion_id == thread.id)
                           .order_by(ColleagueRun.created_at.desc(), ColleagueRun.id.desc()).limit(1))
        if not state["can_resume"] or latest != run.id or (current and current.id != run.id):
            chat.deny("turn_cannot_resume")
        chat.check_turn(db, project, run)
        chat.queue(db, run, settings)
    record_audit(db, action=f"management.turn.{command}", result="allow",
                 actor_participant_id=actor, project_id=project.id,
                 target_type="colleague_run", target_id=str(run.id))
    result = turn_state(db, project, run)
    db.commit()
    return result
