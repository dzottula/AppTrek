"""Project knowledge assistant channel: the owner talks to the system secretary.

One permanent per-project discussion of kind ``secretary``. The owner writes
and reads; everybody else gets 404, including the project lead (KNOW-04.2
§5.3). Dasha answers through the existing colleague runtime
(``colleague_turn``). No tasks are created or changed here. There is no
resume: a stopped or interrupted turn is simply replaced by a new one when
the owner sends the next message (KNOW-04.2 F1 adds ``POST
/turns/{run_id}/stop`` to arm the per-run stop switch mid-turn).
"""
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api import idempotency
from app.api.deps import (Principal, enforce_scope, get_db, get_principal,
                          get_settings, require_csrf)
from app.api.v1.management_chat import (TurnControl, project_messages,
                                        session_actor)
from app.config import Settings
from app.core.errors import DomainError
from app.api.v1.serializers import proposal_dict
from app.models.collab import Discussion, Message, Proposal
from app.models.colleague_runtime import ColleagueRun, ColleagueToolCall
from app.models.gateway import Colleague, ModelRun
from app.models.participant import Participant
from app.models.pipeline import Job
from app.policy.engine import evaluate
from app.services import colleague_runtime as runtime
from app.services import secretary_chat as svc
from app.services.audit import record_audit
from app.services.stops import check_run_stop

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


def secretary_usage(db, run):
    """KNOW-04.2 F3: aggregate of every model call journaled for this turn.

    ``model_run`` rows are linked through ``chat_run_id``; unlike the single
    management link, a secretary turn may make several calls. Missing provider
    data stays ``None`` — zeros never stand in for data the provider did not
    report. A single-call turn keeps the shape of the old ``managed_usage``
    plus the new ``calls`` field.
    """
    rows = list(db.scalars(select(ModelRun).where(
        ModelRun.chat_run_id == run.id).order_by(ModelRun.created_at, ModelRun.id)))
    if not rows:
        return None
    calls = len(rows)
    prompt = (sum(row.prompt_tokens for row in rows)
              if all(row.prompt_tokens is not None for row in rows) else None)
    completion = (sum(row.completion_tokens for row in rows)
                  if all(row.completion_tokens is not None for row in rows) else None)
    cost_unknown = any(row.cost_unknown or row.cost_amount is None for row in rows)
    cost_amount = None if cost_unknown else str(sum(row.cost_amount for row in rows))
    currency = (rows[0].currency
                if all(row.currency == rows[0].currency for row in rows) else None)
    known_latencies = [row.latency_ms for row in rows if row.latency_ms is not None]
    latency_ms = sum(known_latencies) if known_latencies else None
    error_code = next((row.error_code for row in reversed(rows) if row.error_code), None)
    status = "ok" if all(row.status == "ok" for row in rows) else rows[-1].status
    return {"id": str(rows[-1].id), "calls": calls, "status": status,
            "prompt_tokens": prompt, "completion_tokens": completion,
            "cost_amount": cost_amount, "currency": currency,
            "latency_ms": latency_ms, "cost_unknown": cost_unknown,
            "error_code": error_code}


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
    proposals_created = db.scalar(select(func.count()).select_from(ColleagueToolCall).where(
        ColleagueToolCall.run_id == run.id,
        ColleagueToolCall.tool_name == "propose_document_change",
        ColleagueToolCall.allowed.is_(True)))
    return {
        "id": str(run.id), "target": "secretary",
        "generation": str(run.management_job_id) if run.management_job_id else None,
        "status": status, "reason": reason, "usage": secretary_usage(db, run),
        # KNOW-04.2 F1: the per-run stop switch may be armed while the turn
        # still runs; the UI reflects it before the worker observes it.
        "stop_requested": check_run_stop(db, run.id) is not None,
        # A stopped or interrupted secretary turn has no resume: the owner
        # simply sends a new message (a new turn).
        "can_resume": False,
        # KNOW-04.2 F3: 0 lets the UI show "no knowledge changes needed" after
        # a turn that ran to completion without proposing anything.
        "proposals_created": int(proposals_created or 0),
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


@router.post("/turns/{run_id}/stop")
def stop_turn(project_id: uuid.UUID, run_id: uuid.UUID, body: TurnControl,
              principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    """KNOW-04.2 F1: arm the per-run stop switch of a secretary turn.

    Owner only (everybody else gets 404 like the whole channel). The switch
    row is plain, so it commits immediately even though the worker holds the
    ``colleague_run`` row FOR UPDATE for the whole turn. A finished or already
    blocked run records nothing (idempotent race with completion); a repeated
    stop is 200 with a single row and audit only on the first insert.
    """
    enforce_scope(principal, "discussions:write")
    actor = session_actor(principal)
    project, _ = svc.access(db, project_id, actor)
    thread = svc.channel(db, project_id)
    run = db.get(ColleagueRun, run_id)
    if (thread is None or run is None or run.discussion_id != thread.id
            or run.secretary_version is None):
        svc.deny("not_found", 404)
    if body.generation != run.management_job_id:
        svc.deny("stale_turn_generation")
    inserted = False
    if run.status in svc.ACTIVE:
        inserted = svc.request_stop(db, project_id=project.id, run=run, actor_id=actor)
    if inserted:
        record_audit(db, action="secretary.turn.stop", result="allow",
                     actor_participant_id=actor, project_id=project.id,
                     target_type="colleague_run", target_id=str(run.id))
        svc.notify(db, project_id)
    db.commit()
    return turn_state(db, project, run)
