"""Project knowledge assistant channel: the owner talks to the system secretary.

One permanent per-project discussion of kind ``secretary``. The owner writes
and reads; everybody else gets 404, including the project lead (KNOW-04.2
§5.3). Dasha answers through the existing colleague runtime
(``colleague_turn``). No tasks are created or changed here and no stop/resume
endpoints are exposed: stops keep working through the existing stop
mechanisms.
"""
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import idempotency
from app.api.deps import (Principal, enforce_scope, get_db, get_principal,
                          get_settings, require_csrf)
from app.api.v1.management_chat import managed_usage, project_messages, session_actor
from app.config import Settings
from app.core.errors import DomainError
from app.api.v1.serializers import proposal_dict
from app.models.collab import Discussion, Message, Proposal
from app.models.colleague_runtime import ColleagueRun
from app.models.gateway import Colleague
from app.models.participant import Participant
from app.models.pipeline import Job
from app.policy.engine import evaluate
from app.services import colleague_runtime as runtime
from app.services import management_chat as mgmt
from app.services import secretary_chat as svc

router = APIRouter(prefix="/projects/{project_id}/secretary/channel")


class PostSecretaryMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30000)]
    client_message_id: Annotated[str, StringConstraints(min_length=1, max_length=255)] | None = None


def participant_view(db, participant_id, *, target, colleague=None):
    """Channel header card; the same field names as strategy participant_view."""
    if participant_id is None and colleague is None:
        return {"target": target, "participant_id": None, "name": None, "kind": None,
                "available": False, "reason": f"{target}_missing"}
    person = (db.get(Participant, participant_id, populate_existing=True)
              if participant_id else None)
    if colleague is None and participant_id:
        colleague = db.scalar(select(Colleague).where(Colleague.participant_id == participant_id))
    name = colleague.name if colleague else (person.display_name if person else None)
    kind = colleague.kind if colleague else (person.kind if person else None)
    if person is None and colleague is None:
        available, reason = False, f"{target}_missing"
    elif person is not None and (person.archived_at is not None or person.stopped):
        available, reason = False, "participant_unavailable"
    elif person is None and colleague is not None and colleague.status != "active":
        available, reason = False, "colleague_disabled"
    elif person is None and colleague is not None and colleague.kind != "internal":
        available, reason = False, "colleague_external"
    elif person is None and colleague is not None and participant_id is None:
        available, reason = False, "delivery_unavailable"
    else:
        available, reason = True, None
    return {"target": target,
            "participant_id": str(participant_id) if participant_id else None,
            "name": name, "kind": kind, "available": available, "reason": reason}


def secretary_view(db):
    """The system secretary card; availability follows the colleague seat."""
    row = svc.secretary(db)
    if row is None:
        return participant_view(db, None, target="secretary")
    participant_id = row.participant_id
    if participant_id is None and row.status == "active" and row.kind == "internal":
        try:
            participant_id = runtime.ensure_colleague_participant(db, row).id
        except DomainError:
            participant_id = None
    if row.status != "active":
        available, reason = False, "colleague_disabled"
    elif row.kind != "internal":
        available, reason = False, "colleague_external"
    elif participant_id is None:
        available, reason = False, "delivery_unavailable"
    else:
        available, reason = True, None
    return {"target": "secretary",
            "participant_id": str(participant_id) if participant_id else None,
            "name": row.name, "kind": row.kind, "available": available, "reason": reason}


def turn_state(db, project, run):
    """The same contract as strategy turn_state, bound to the secretary seat."""
    job = db.get(Job, run.management_job_id) if run.management_job_id else None
    status, reason = run.status, run.error_code
    seat = svc.secretary(db)
    valid_seat = (seat is not None and run.secretary_version is not None
                  and seat.seat_version == run.secretary_version)
    if status in svc.ACTIVE:
        if not valid_seat:
            status, reason = "blocked", "stale_assignment"
        elif job is None:
            status, reason = "blocked", "delivery_unavailable"
        elif job.status == "failed":
            status, reason = "blocked", "worker_interrupted"
    result = mgmt.saved_result(db, run)
    return {
        "id": str(run.id), "target": "secretary",
        "generation": str(run.management_job_id) if run.management_job_id else None,
        "status": status, "reason": reason, "usage": managed_usage(result),
        "can_resume": bool(
            status == "blocked" and valid_seat
            and reason in ("turn_stopped", "worker_interrupted")
            and (run.dispatch_at is None or bool(result and result.management_answer))
            and run.management_job_id is not None),
    }


def turns_view(db, project, thread, messages):
    if thread is None:
        return []
    runs = list(db.scalars(select(ColleagueRun).where(
        ColleagueRun.discussion_id == thread.id,
        ColleagueRun.secretary_version.is_not(None),
    ).order_by(ColleagueRun.created_at, ColleagueRun.id)))
    request = next((message for message in reversed(messages)
                    if message.author_participant_id == project.owner_participant_id), None)
    shown = [run for run in runs
             if run.status in svc.ACTIVE or (request is not None and run.trigger_message_id == request.id)]
    shown.sort(key=lambda run: (run.created_at, run.id))
    return [turn_state(db, project, run) for run in shown]


@router.get("")
def read_channel(project_id: uuid.UUID, before: int | None = Query(None, ge=1),
                 principal: Principal = Depends(get_principal), db: Session = Depends(get_db)):
    actor = session_actor(principal)
    # Reading must not wait for the worker: a running turn holds a KEY SHARE
    # lock on the project row until its transaction ends, so a FOR UPDATE
    # here would freeze every poll for the whole model call. Creating the
    # channel keeps its own serialization inside svc.open_channel (rare path).
    project, owner = svc.access(db, project_id, actor)
    thread = svc.open_channel(db, project, actor)
    stmt = select(Message).where(Message.discussion_id == thread.id, Message.hidden_at.is_(None))
    if before is not None:
        stmt = stmt.where(Message.number < before)
    messages = list(db.scalars(stmt.order_by(Message.number.desc()).limit(51)))
    latest = messages[:50][::-1]
    result = {
        "id": str(thread.id), "kind": thread.kind, "title": thread.title,
        "owner": owner, "is_lead": actor == project.lead_id,
        "active": project.status == "active",
        "lead_version": project.lead_version,
        "lead_id": str(project.lead_id) if project.lead_id else None,
        "participants": {"owner": participant_view(db, project.owner_participant_id, target="owner"),
                         "lead": participant_view(db, project.lead_id, target="lead"),
                         "secretary": secretary_view(db)},
        "messages": project_messages(db, latest),
        "before": messages[49].number if len(messages) > 50 else None,
        "turns": turns_view(db, project, thread, latest),
    }
    db.commit()
    return result


@router.get("/proposals")
def list_proposals(project_id: uuid.UUID,
                   principal: Principal = Depends(get_principal),
                   db: Session = Depends(get_db)) -> dict:
    """Proposal list of the secretary channel; owner only (KNOW-04.2 §5.3)."""
    enforce_scope(principal, "discussions:read")
    actor = session_actor(principal)
    project, owner = svc.access(db, project_id, actor)
    thread = svc.channel(db, project_id)
    if thread is None:
        return {"proposals": []}
    rows = list(db.scalars(select(Proposal).where(
        Proposal.discussion_id == thread.id).order_by(Proposal.created_at, Proposal.id)))
    return {"proposals": [proposal_dict(p, db=db, viewer_id=principal.participant_id)
                          for p in rows]}


@router.post("/messages", status_code=201)
def send(project_id: uuid.UUID, body: PostSecretaryMessage, request: Request,
         key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
         principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
         settings: Settings = Depends(get_settings)):
    enforce_scope(principal, "discussions:write")
    actor = session_actor(principal)
    # No project lock here either: a running turn holds a KEY SHARE lock on
    # the project row, and the owner must get the 409 below immediately.
    project, owner = svc.access(db, project_id, actor)
    if not owner:
        svc.deny("owner_required", 403)
    if project.status != "active":
        svc.deny("inactive_project")
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    allowed = evaluate(db, action="management.chat_request",
                       participant=principal.participant, project_id=project_id)
    if allowed.decision != "allow":
        svc.deny(allowed.reason_code)
    thread = svc.channel(db, project_id)
    if thread is None:
        thread = svc.open_channel(db, project, actor)
    # Fast rejection before any row lock; a committed run is already visible.
    if svc.current_run(db, thread):
        svc.deny("turn_in_progress")
    # Serialize sends on the discussion row and re-check under it, otherwise
    # two simultaneous POSTs could both pass the check above.
    db.scalar(select(Discussion).where(Discussion.id == thread.id).with_for_update())
    if svc.current_run(db, thread):
        svc.deny("turn_in_progress")
    message = svc.append(db, thread, actor, body.body,
                         meta={"client_message_id": body.client_message_id}
                         if body.client_message_id else None,
                         action="secretary.message")
    run = svc.schedule(db, project, thread, message, settings)
    result = {"message": project_messages(db, [message])[0],
              "turns": [turn_state(db, project, run)]}
    idempotency.store(db, guard, status=201, body=result)
    db.commit()
    return result
