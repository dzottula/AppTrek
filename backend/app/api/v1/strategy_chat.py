"""Protected strategy and task channels for the owner and management roles.

The strategy tab keeps its own private discussion per project, separate from
the management (plan) channel. Only the assigned project roles take part:
the owner writes, the project manager (lead) and the technical advisor answer
through the existing colleague runtime. Typed proposals take effect only after
an authorized decision.
"""
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import idempotency
from app.api.deps import Principal, get_db, get_principal, get_settings, require_csrf
from app.api.v1.management_chat import managed_usage, session_actor
from app.api.v1.serializers import message_attachments, message_dict
from app.config import Settings
from app.models.collab import Message, Proposal
from app.models.colleague_runtime import ColleagueRun
from app.models.gateway import Colleague
from app.models.instance_settings import InstanceSettings
from app.models.participant import Participant
from app.models.pipeline import Job
from app.models.project import Project
from app.models.task import Task
from app.policy.engine import evaluate
from app.services import management_chat as chat
from app.services import management_actions
from app.services import attachments
from app.services.audit import record_audit
from app.services.membership import active_membership
from app.services.specs import visible_management_origin

router = APIRouter(prefix="/projects/{project_id}")
STRATEGY = "/strategy/channel"
TASK_MANAGEMENT = "/tasks/{task_id}/management/channel"

TARGETS = ("lead", "advisor")


class PostStrategyMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Either a non-empty body or at least one attachment is required.
    body: Annotated[str, StringConstraints(strip_whitespace=True, max_length=30000)]
    attachment_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    target: Literal["lead", "advisor", "all"]
    lead_version: int
    advisor_version: int

    @model_validator(mode="after")
    def _body_or_attachments(self):
        if not self.body and not self.attachment_ids:
            raise ValueError("body or attachment_ids is required")
        return self


class TurnControl(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: uuid.UUID | None


class ProposalDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    digest: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    decision: Literal["accept", "reject"]
    reason: Annotated[str, StringConstraints(max_length=1000)] | None = None


def access(db, project_id, actor_id, *, lock=False):
    """Owner, project lead and technical advisor may read; others get 404."""
    if lock:
        db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = db.get(Project, project_id, populate_existing=True, with_for_update=lock)
    member = active_membership(db, participant_id=actor_id, scope_kind="project", scope_id=project_id)
    allowed = ({project.owner_participant_id, project.lead_id, project.advisor_id}
               if project is not None else set())
    if project is None or member is None or member.role == "viewer" or actor_id not in allowed:
        chat.deny("not_found", 404)
    is_owner = member.role == "owner" and project.owner_participant_id == actor_id
    return project, is_owner


def scope(db, project_id, actor, task_id, *, lock=False):
    if task_id is None:
        project, owner = access(db, project_id, actor, lock=lock)
        return project, owner, None, chat.STRATEGY_KIND
    project, owner = chat.access(db, project_id, actor, lock=lock)
    task = db.get(Task, task_id, populate_existing=True, with_for_update=lock)
    if task is None or task.project_id != project.id:
        chat.deny("not_found", 404)
    return project, owner, task, chat.TASK_MANAGEMENT_KIND


def participant_view(db, project, target):
    participant_id = chat.strategy_actor_id(project, target)
    if participant_id is None:
        return {"target": target, "participant_id": None, "name": None, "kind": None,
                "available": False, "reason": f"{target}_missing"}
    person = db.get(Participant, participant_id, populate_existing=True)
    colleague = db.scalar(select(Colleague).where(Colleague.participant_id == participant_id))
    name = colleague.name if colleague else (person.display_name if person else None)
    kind = colleague.kind if colleague else (person.kind if person else None)
    if person is None or person.archived_at is not None or person.stopped:
        available, reason = False, "participant_unavailable"
    elif person.kind == "human":
        available, reason = False, "human_participant"
    elif colleague is None or colleague.kind != "internal" or colleague.status != "active":
        available, reason = False, "delivery_unavailable"
    else:
        available, reason = True, None
    return {"target": target, "participant_id": str(participant_id), "name": name,
            "kind": kind, "available": available, "reason": reason}


def message_cards(db, project, messages):
    """Message cards with the author's name and project role."""
    ids = {message.author_participant_id for message in messages}
    people = {person.id: person for person in db.scalars(
        select(Participant).where(Participant.id.in_(ids)).execution_options(populate_existing=True))} if ids else {}
    colleagues = {colleague.participant_id: colleague for colleague in db.scalars(
        select(Colleague).where(Colleague.participant_id.in_(ids)))} if ids else {}
    attachments_by_message = message_attachments(db, messages)
    cards = []
    for message in messages:
        person = people.get(message.author_participant_id)
        colleague = colleagues.get(message.author_participant_id)
        if message.author_participant_id == project.owner_participant_id:
            role = "owner"
        elif message.author_participant_id == project.lead_id:
            role = "lead"
        elif message.author_participant_id == project.advisor_id:
            role = "advisor"
        else:
            role = "member"
        name = colleague.name if colleague else (person.display_name if person else None)
        cards.append({**message_dict(message), "author_name": name, "author_role": role,
                      "attachments": attachments_by_message.get(message.id, [])})
    return cards


def turn_state(db, project, run):
    job = db.get(Job, run.management_job_id) if run.management_job_id else None
    status, reason = run.status, run.error_code
    if run.strategy_target == "lead":
        current, version = project.lead_version, run.lead_version
    else:
        current, version = project.advisor_version, run.advisor_version
    valid_assignment = chat.strategy_actor_id(project, run.strategy_target) is not None and version == current
    if status in chat.ACTIVE:
        if not valid_assignment:
            status, reason = "blocked", "stale_assignment"
        elif job is None:
            status, reason = "blocked", "delivery_unavailable"
        elif job.status == "failed":
            status, reason = "blocked", "worker_interrupted"
    result = chat.saved_result(db, run)
    return {
        "id": str(run.id), "target": run.strategy_target,
        "generation": str(run.management_job_id) if run.management_job_id else None,
        "status": status, "reason": reason, "usage": managed_usage(result),
        "can_resume": bool(
            status == "blocked" and valid_assignment
            and reason in ("turn_stopped", "worker_interrupted")
            and (run.dispatch_at is None or bool(result and result.management_answer))
            and run.management_job_id is not None),
    }


def turns_view(db, project, thread, messages):
    if thread is None:
        return []
    runs = list(db.scalars(select(ColleagueRun).where(
        ColleagueRun.discussion_id == thread.id,
        ColleagueRun.strategy_target.is_not(None),
    ).order_by(ColleagueRun.created_at, ColleagueRun.id)))
    latest_by_target = {}
    for run in runs:
        latest_by_target[run.strategy_target] = run
    request = next((message for message in reversed(messages)
                    if message.author_participant_id == project.owner_participant_id), None)
    shown = [run for run in latest_by_target.values()
             if run.status in chat.ACTIVE or (request is not None and run.trigger_message_id == request.id)]
    shown.sort(key=lambda run: (TARGETS.index(run.strategy_target), run.created_at))
    return [turn_state(db, project, run) for run in shown]


@router.get(STRATEGY)
@router.get(TASK_MANAGEMENT)
def read_channel(project_id: uuid.UUID, before: int | None = Query(None, ge=1),
                 principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
                 task_id: uuid.UUID | None = None):
    actor = session_actor(principal)
    project, owner, task, kind = scope(db, project_id, actor, task_id)
    thread = chat.channel(db, project_id, kind, task_id)
    messages, latest, proposals = [], [], []
    if thread:
        stmt = select(Message).where(Message.discussion_id == thread.id, Message.hidden_at.is_(None))
        if before is not None:
            stmt = stmt.where(Message.number < before)
        messages = list(db.scalars(stmt.order_by(Message.number.desc()).limit(51)))
        latest = messages[:50][::-1]
        if (owner or actor == project.lead_id) and latest:
            sources = [message.id for message in latest if message.moderated_at is None]
            proposals = list(db.scalars(select(Proposal).where(
                Proposal.discussion_id == thread.id, Proposal.message_id.in_(sources),
                Proposal.management_action.is_not(None),
            ).order_by(Proposal.created_at, Proposal.id)))
    return {
        "id": str(thread.id) if thread else None,
        "owner": owner, "active": project.status == "active" and (task is None or task.archived_at is None),
        "lead_version": project.lead_version, "advisor_version": project.advisor_version,
        "lead_id": str(project.lead_id) if project.lead_id else None,
        "advisor_id": str(project.advisor_id) if project.advisor_id else None,
        "participants": {"lead": participant_view(db, project, "lead"),
                         "advisor": participant_view(db, project, "advisor")},
        "messages": message_cards(db, project, latest),
        "before": messages[49].number if len(messages) > 50 else None,
        "turns": turns_view(db, project, thread, latest),
        "proposals": [management_actions.view(proposal) for proposal in proposals],
        "origin": visible_management_origin(db, project.id, actor, task.management_origin) if task else None,
    }


@router.post(STRATEGY + "/messages", status_code=201)
@router.post(TASK_MANAGEMENT + "/messages", status_code=201)
def send(project_id: uuid.UUID, body: PostStrategyMessage, request: Request,
         key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
         principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
         settings: Settings = Depends(get_settings), task_id: uuid.UUID | None = None):
    actor = session_actor(principal)
    project, owner, task, kind = scope(db, project_id, actor, task_id, lock=True)
    if not owner:
        chat.deny("management_owner_required", 403)
    if project.status != "active" or (task is not None and task.archived_at is not None):
        chat.deny("inactive_project")
    if (body.lead_version, body.advisor_version) != (project.lead_version, project.advisor_version):
        chat.deny("stale_assignment")
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    targets = list(TARGETS) if body.target == "all" else [body.target]
    for target in targets:
        if chat.strategy_actor_id(project, target) is None:
            chat.deny(f"{target}_missing")
    allowed = evaluate(db, action="management.chat_request",
                       participant=principal.participant, project_id=project_id)
    if allowed.decision != "allow":
        chat.deny(allowed.reason_code)
    thread = chat.open_channel(db, project, actor, kind=kind, task_id=task_id)
    if chat.current_run(db, thread):
        chat.deny("turn_active")
    # An explicit refusal before the message exists: a target colleague whose
    # model cannot accept images never receives a vision-bound turn.
    attachments.require_vision_for_images(
        db, body.attachment_ids,
        [chat.strategy_actor_id(project, target) for target in targets],
    )
    meta = {"strategy_target": body.target}
    if task is not None:
        meta["task_version"] = task.version
    message = chat.append(db, thread, actor, body.body, meta=meta, action=f"{kind}.message")
    # Bind the staged uploads before the turns are scheduled; a bind failure
    # rolls the whole transaction back, so the message never exists alone.
    attachments.bind(db, project_id=project_id, message=message,
                     attachment_ids=body.attachment_ids)
    runs = [chat.schedule_strategy(db, project, thread, message, settings, target)
            for target in targets]
    result = {"message": message_cards(db, project, [message])[0],
              "turns": [turn_state(db, project, run) for run in runs]}
    idempotency.store(db, guard, status=201, body=result)
    db.commit()
    return result


@router.post(STRATEGY + "/turns/{run_id}/{command}")
@router.post(TASK_MANAGEMENT + "/turns/{run_id}/{command}")
def control(project_id: uuid.UUID, run_id: uuid.UUID, command: Literal["stop", "resume"],
            body: TurnControl,
            principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
            settings: Settings = Depends(get_settings), task_id: uuid.UUID | None = None):
    actor = session_actor(principal)
    project, owner, _, kind = scope(db, project_id, actor, task_id, lock=True)
    if not owner:
        chat.deny("management_owner_required", 403)
    thread = chat.channel(db, project_id, kind, task_id)
    run = db.scalar(select(ColleagueRun).where(
        ColleagueRun.id == run_id, ColleagueRun.discussion_id == thread.id,
        ColleagueRun.strategy_target.is_not(None),
    ).with_for_update()) if thread else None
    if run is None:
        chat.deny("not_found", 404)
    state = turn_state(db, project, run)
    if body.generation != run.management_job_id:
        chat.deny("stale_turn_generation")
    if command == "stop" and state["status"] in chat.ACTIVE:
        run.status, run.error_code = "blocked", "turn_stopped"
    if command == "resume":
        if state["status"] in chat.ACTIVE and run.error_code is None:
            return state
        newer = db.scalar(select(ColleagueRun.id).where(
            ColleagueRun.discussion_id == thread.id,
            ColleagueRun.strategy_target == run.strategy_target,
            ColleagueRun.strategy_target.is_not(None),
        ).order_by(ColleagueRun.created_at.desc(), ColleagueRun.id.desc()).limit(1))
        if not state["can_resume"] or newer != run.id or chat.current_run(db, thread):
            chat.deny("turn_cannot_resume")
        chat.check_turn(db, project, run)
        chat.queue(db, run, settings)
    chat.notify(db, project_id)
    record_audit(db, action=f"strategy.turn.{command}", result="allow",
                 actor_participant_id=actor, project_id=project.id,
                 target_type="colleague_run", target_id=str(run.id))
    result = turn_state(db, project, run)
    db.commit()
    return result


@router.post(STRATEGY + "/proposals/{proposal_id}/decision")
@router.post(TASK_MANAGEMENT + "/proposals/{proposal_id}/decision")
def decide_proposal(project_id: uuid.UUID, proposal_id: uuid.UUID, body: ProposalDecision,
                    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                    task_id: uuid.UUID | None = None):
    actor = session_actor(principal)
    # Scope is checked against the project before any proposal IDs are resolved.
    project, owner, _, kind = scope(db, project_id, actor, task_id, lock=True)
    if not owner:
        chat.deny("management_owner_required", 403)
    thread = chat.channel(db, project.id, kind, task_id)
    proposal = management_actions.decide(db, project, thread, principal.participant,
                                         proposal_id, body.digest, body.decision, body.reason)
    response = {"proposal": management_actions.view(proposal)}
    db.commit()
    return response
