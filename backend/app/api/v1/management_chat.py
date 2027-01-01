"""The active owner and project lead share a single protected channel."""
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import idempotency
from app.api.deps import Principal, get_db, get_principal, get_settings, require_csrf
from app.api.v1.serializers import message_attachments, message_dict, model_run_dict
from app.config import Settings
from app.models.collab import Message
from app.models.colleague_runtime import ColleagueRun
from app.models.gateway import Colleague, ModelRun
from app.models.participant import Participant
from app.models.pipeline import Job
from app.models.management import ManagementConsultation, ManagementTaskBatch, PlanRevision
from app.models.project import Project
from app.models.instance_settings import InstanceSettings
from app.policy.engine import evaluate
from app.services import attachments
from app.services import management_chat as chat, management_plan, plan_versions, task_batches
from app.services.audit import record_audit
from app.services.membership import active_membership

router = APIRouter(prefix="/projects/{project_id}/management/channel")


class PostMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Either a non-empty body or at least one attachment is required.
    body: Annotated[str, StringConstraints(strip_whitespace=True, max_length=30000)]
    attachment_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    intent: Literal["note", "request_reply", "reply"]
    lead_version: int
    run_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def _body_or_attachments(self):
        if not self.body and not self.attachment_ids:
            raise ValueError("body or attachment_ids is required")
        return self


class TurnControl(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: uuid.UUID | None


class PreparePlan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30000)]
    lead_version: int
    base_revision_id: uuid.UUID | None = None
    progress_version: int = Field(default=0, ge=0)


class ConsultationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    response: Annotated[str, StringConstraints(min_length=2, max_length=262144)]


PlanReason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class PlanCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    progress_version: int = Field(ge=0)
    reason: PlanReason


class PlanDecisionCommand(PlanCommand):
    decision: Literal["approve", "reject", "request_changes"]


class PlanAdvanceCommand(PlanCommand):
    stage_id: uuid.UUID
    evidence: dict[str, uuid.UUID] = Field(max_length=20)
    next_detail: PlanReason | None = None


class PrepareBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision_id: uuid.UUID
    progress_version: int = Field(ge=1)
    reason: PlanReason


class BatchDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    reason: PlanReason
    decision: Literal["approve", "reject"]


class BatchResolution(BaseModel):
    model_config = ConfigDict(extra="forbid")
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    resolutions: dict[str, uuid.UUID | None] = Field(min_length=1, max_length=50)


def session_actor(principal):
    if principal.auth_kind != "session":
        chat.deny("session_required", 403)
    return principal.participant_id


def project_messages(db, messages):
    authors = dict(db.execute(select(Participant.id, Participant.display_name).where(
        Participant.id.in_({message.author_participant_id for message in messages})
    )).all()) if messages else {}
    attachments_by_message = message_attachments(db, messages)
    return [{**message_dict(message), "author_name": authors.get(message.author_participant_id),
             "attachments": attachments_by_message.get(message.id, [])}
            for message in messages]


def managed_usage(result):
    if result is None:
        return None
    usage = model_run_dict(result)
    return {k: usage[k] for k in (
        "id", "status", "prompt_tokens", "completion_tokens", "cost_amount",
        "currency", "latency_ms", "cost_unknown", "error_code")}


def consultation_state(db, consultation):
    state = management_plan.public_state(consultation)
    if state is None:
        return None
    runs = db.execute(select(ColleagueRun, Colleague.participant_id, ModelRun)
                      .outerjoin(Colleague, Colleague.id == ColleagueRun.colleague_id)
                      .outerjoin(ModelRun, ModelRun.management_run_id == ColleagueRun.id)
                      .where(ColleagueRun.management_consultation_id == consultation.id)
                      .order_by(ColleagueRun.created_at, ColleagueRun.id))
    state["steps"] = [{"id": str(run.id), "step": run.management_step, "status": run.status,
                       "actor_id": str(actor) if actor else None,
                       "created_at": run.created_at.isoformat(),
                       "usage": managed_usage(result)}
                      for run, actor, result in runs]
    return state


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
    consultation = (db.get(ManagementConsultation, run.management_consultation_id)
                    if run.management_consultation_id else None)
    batch = db.get(ManagementTaskBatch, run.management_batch_id) if run.management_batch_id else None
    usage = managed_usage(result)
    return {"id": str(run.id), "generation": str(run.management_job_id) if run.management_job_id else None,
            "status": status,
            "reason": reason, "usage": usage,
            "can_resume": status == "blocked" and run.lead_version == project.lead_version
            and reason in ("turn_stopped", "worker_interrupted")
            and (consultation is None or consultation.state not in ("proposed", "blocked", "cancelled"))
            and (batch is None or batch.state == "preparing")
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
    progress, active_plan = plan_versions.base(db, project.id)
    return {"id": str(thread.id) if thread else None,
            "base_revision_id": str(active_plan.id) if active_plan else None,
            "progress_version": progress.version if progress else 0,
            "lead_version": project.lead_version, "owner": owner,
            "lead_id": project.lead_id, "is_lead": actor == project.lead_id,
            "active": project.status == "active",
            "consultation": consultation_state(db, management_plan.latest(db, project.id)),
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


@router.post("/plan-proposals", status_code=202)
def prepare_plan(project_id: uuid.UUID, body: PreparePlan, request: Request,
                 key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                 principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                 settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, owner = chat.access(db, project_id, actor, lock=True, owner=True)
    if not owner:
        chat.deny("management_owner_required", 403)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    if body.lead_version != project.lead_version:
        chat.deny("stale_assignment")
    progress, base_revision = plan_versions.base(db, project.id)
    if (body.base_revision_id != (base_revision.id if base_revision else None)
            or body.progress_version != (progress.version if progress else 0)):
        chat.deny("stale_plan_base")
    current_plan = management_plan.latest(db, project.id)
    if current_plan and current_plan.state not in ("proposed", "blocked", "cancelled"):
        chat.deny("consultation_active")
    allowed = evaluate(db, action="management.prepare", participant=principal.participant,
                       project_id=project_id)
    if allowed.decision != "allow":
        chat.deny(allowed.reason_code)
    thread = chat.open_channel(db, project, actor)
    active = chat.current_run(db, thread)
    if active:
        chat.deny("turn_active")
    row = management_plan.start(db, project=project, discussion=thread,
                                initiator_id=actor, prompt_text=body.request, settings=settings)
    result = management_plan.public_state(row)
    idempotency.store(db, guard, status=202, body=result)
    db.commit()
    return result


@router.get("/plan-proposals/latest")
def read_plan_proposal(project_id: uuid.UUID, principal: Principal = Depends(get_principal),
                       db: Session = Depends(get_db)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor)
    return consultation_state(db, management_plan.latest(db, project.id))


@router.get("/consultations/{consultation_id}")
def read_consultation(project_id: uuid.UUID, consultation_id: uuid.UUID,
                      principal: Principal = Depends(get_principal), db: Session = Depends(get_db)):
    project, _ = chat.access(db, project_id, session_actor(principal))
    row = db.get(ManagementConsultation, consultation_id)
    if row is None or row.project_id != project.id:
        chat.deny("not_found", 404)
    return consultation_state(db, row)


def plan_state(db, project, before=None):
    progress, active = plan_versions.base(db, project.id)
    query = select(PlanRevision).where(PlanRevision.project_id == project.id)
    if before is not None:
        query = query.where(PlanRevision.number < before)
    rows = list(db.scalars(query.order_by(PlanRevision.number.desc()).limit(21)))
    latest = plan_versions.decision(db, active, "advance") if active else None
    return {"active": plan_versions.view(db, project, active, progress),
            "stage_work": task_batches.stage_work(db, active),
            "history": [plan_versions.view(db, project, row, progress) for row in rows[:20]],
            "before": rows[19].number if len(rows) > 20 else None,
            "progress_version": progress.version if progress else 0,
            "current_stage_id": str(progress.current_stage_id) if progress and progress.current_stage_id else None,
            "completed": progress.completed if progress else {},
            "window": latest.facts.get("window", {}) if latest else {}}


@router.get("/plans")
def get_plans(project_id: uuid.UUID, before: int | None = Query(None, ge=1),
              principal: Principal = Depends(get_principal), db: Session = Depends(get_db)):
    project, owner = chat.access(db, project_id, session_actor(principal))
    return {**plan_state(db, project, before), "owner": owner}


def project_batch(db, project, batch_id):
    batch = db.get(ManagementTaskBatch, batch_id, populate_existing=True)
    if batch is None or batch.project_id != project.id:
        chat.deny("not_found", 404)
    return batch


def batch_reply(db, batch, guard, *, status=200):
    result = task_batches.view(batch)
    idempotency.store(db, guard, status=status, body=result)
    chat.notify(db, batch.project_id)
    db.commit()
    return result


@router.get("/task-batches/latest")
def read_latest_batch(project_id: uuid.UUID, principal: Principal = Depends(get_principal),
                      db: Session = Depends(get_db)):
    project, owner = chat.access(db, project_id, session_actor(principal))
    batch = task_batches.latest(db, project.id)
    if batch is None:
        return None
    result = task_batches.view(batch)
    result["owner"] = owner
    if batch.state == "preparing" and principal.participant_id == batch.lead_id:
        result["input"] = batch.input
        result["response_schema"] = task_batches.response_example(batch)
    return result


@router.post("/task-batches", status_code=202)
def prepare_batch(project_id: uuid.UUID, body: PrepareBatch, request: Request,
                  key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                  settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor, lock=True, owner=True)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    allowed = evaluate(db, action="management.prepare", participant=principal.participant, project_id=project_id)
    if allowed.decision != "allow":
        chat.deny(allowed.reason_code)
    thread = chat.open_channel(db, project, actor)
    if chat.current_run(db, thread):
        chat.deny("turn_active")
    batch, lead = task_batches.prepare(db, project, body.revision_id, body.progress_version,
                                      principal.participant, body.reason, settings)
    message = chat.append(db, thread, actor, f"[Prepare task batch {batch.id}]\n{body.reason}")
    if lead.kind != "human":
        run = chat.schedule(db, project, thread, message, settings)
        run.management_batch_id = batch.id
        if run.status == "blocked":
            batch.state, batch.error_code = "blocked", run.error_code
    record_audit(db, action="management.prepare_batch", result="allow", actor_participant_id=actor,
                 project_id=project_id, target_type="management_task_batch", target_id=str(batch.id))
    return batch_reply(db, batch, guard, status=202)


@router.post("/task-batches/{batch_id}/response")
def respond_batch(project_id: uuid.UUID, batch_id: uuid.UUID, body: ConsultationResponse, request: Request,
                  key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                  settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor, lock=True)
    batch = project_batch(db, project, batch_id)
    if actor != project.lead_id or actor != batch.lead_id or principal.participant.kind != "human":
        chat.deny("not_found", 404)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    task_batches.publish(db, project, batch, body.response, settings)
    return batch_reply(db, batch, guard)


@router.post("/task-batches/{batch_id}/decision")
def decide_batch(project_id: uuid.UUID, batch_id: uuid.UUID, body: BatchDecision, request: Request,
                 key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                 principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                 settings: Settings = Depends(get_settings)):
    project, owner = chat.access(db, project_id, session_actor(principal), lock=True)
    batch = project_batch(db, project, batch_id)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    if body.decision == "approve":
        task_batches.apply(db, project, batch, principal.participant, owner, body.digest, body.reason)
    else:
        if not owner:
            chat.deny("management_owner_required", 403)
        if batch.state != "proposed" or batch.digest != body.digest:
            chat.deny("stale_task_batch")
        batch.state = "rejected"
        batch.result = {"actor_id": str(principal.participant_id), "reason": body.reason,
                        "subject_hash": body.digest}
    return batch_reply(db, batch, guard)


@router.post("/task-batches/{batch_id}/resolve")
def resolve_batch(project_id: uuid.UUID, batch_id: uuid.UUID, body: BatchResolution, request: Request,
                  key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                  settings: Settings = Depends(get_settings)):
    project, _ = chat.access(db, project_id, session_actor(principal), lock=True, owner=True)
    batch = project_batch(db, project, batch_id)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    task_batches.resolve(db, project, batch, principal.participant, body.digest, body.resolutions, settings)
    return batch_reply(db, batch, guard)


@router.post("/task-batches/{batch_id}/cancel")
def cancel_batch(project_id: uuid.UUID, batch_id: uuid.UUID, principal: Principal = Depends(require_csrf),
                 db: Session = Depends(get_db)):
    project, _ = chat.access(db, project_id, session_actor(principal), lock=True, owner=True)
    batch = project_batch(db, project, batch_id)
    if batch.state in ("preparing", "proposed"):
        batch.state = "cancelled"
        for run in db.scalars(select(ColleagueRun).where(
                ColleagueRun.management_batch_id == batch.id, ColleagueRun.status.in_(chat.ACTIVE))):
            run.status, run.error_code = "blocked", "turn_stopped"
        record_audit(db, action="management.cancel_batch", result="allow",
                     actor_participant_id=principal.participant_id, project_id=project.id,
                     target_type="management_task_batch", target_id=str(batch.id))
    return batch_reply(db, batch, None)


def plan_mutation(db, project, revision_id, body):
    row = db.get(PlanRevision, revision_id)
    if row is None or row.project_id != project.id:
        chat.deny("not_found", 404)
    progress, _ = plan_versions.base(db, project.id)
    if row.digest != body.digest or body.progress_version != (progress.version if progress else 0):
        chat.deny("stale_plan_subject")
    return row, progress


@router.post("/plans/{revision_id}/decisions")
def decide_plan(project_id: uuid.UUID, revision_id: uuid.UUID, body: PlanDecisionCommand, request: Request,
                key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                settings: Settings = Depends(get_settings)):
    project, owner = chat.access(db, project_id, session_actor(principal), lock=True)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    row, _ = plan_mutation(db, project, revision_id, body)
    plan_versions.decide(db, project, row, principal.participant, owner, body.decision, body.reason)
    result = plan_state(db, project)
    idempotency.store(db, guard, status=200, body=result)
    db.commit()
    return result


@router.post("/plans/{revision_id}/advance")
def advance_plan(project_id: uuid.UUID, revision_id: uuid.UUID, body: PlanAdvanceCommand, request: Request,
                 key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                 principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                 settings: Settings = Depends(get_settings)):
    project, owner = chat.access(db, project_id, session_actor(principal), lock=True)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    row, progress = plan_mutation(db, project, revision_id, body)
    if progress is None or progress.revision_id != row.id:
        chat.deny("stale_plan_base")
    plan_versions.advance(db, project, row, progress, principal.participant, owner,
                          body.stage_id, body.evidence, body.reason, body.next_detail)
    result = plan_state(db, project)
    idempotency.store(db, guard, status=200, body=result)
    db.commit()
    return result


@router.post("/plan-proposals/{consultation_id}/cancel")
def cancel_consultation(project_id: uuid.UUID, consultation_id: uuid.UUID, request: Request,
                        key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                        principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                        settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, owner = chat.access(db, project_id, actor, lock=True, owner=True)
    if not owner:
        chat.deny("management_owner_required", 403)
    row = db.scalar(select(ManagementConsultation).where(
        ManagementConsultation.id == consultation_id,
        ManagementConsultation.project_id == project_id).with_for_update())
    if row is None:
        chat.deny("not_found", 404)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body={"consultation_id": consultation_id},
                                      ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    if row.state not in ("proposed", "blocked", "cancelled"):
        row.state, row.error_code, row.expected_actor_id = "cancelled", "owner_cancelled", None
        for run in db.scalars(select(ColleagueRun).where(
                ColleagueRun.management_consultation_id == row.id, ColleagueRun.status.in_(chat.ACTIVE))):
            run.status, run.error_code = "blocked", "owner_cancelled"
        chat.notify(db, project_id)
    result = management_plan.public_state(row)
    idempotency.store(db, guard, status=200, body=result)
    record_audit(db, action="management.consultation.cancel", result="allow", actor_participant_id=actor,
                 project_id=project_id, target_type="management_consultation", target_id=str(row.id))
    db.commit()
    return result


@router.get("/consultation-input")
def read_consultation_input(project_id: uuid.UUID,
                            principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
                            settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    row = management_plan.latest(db, project_id)
    member = active_membership(db, participant_id=actor, scope_kind="project", scope_id=project_id)
    if (row is None or member is None or actor != row.advisor_id or actor != row.expected_actor_id
            or row.state not in ("awaiting_opinion", "awaiting_reply")):
        chat.deny("not_found", 404)
    project = db.get(Project, project_id)
    management_plan.stop_versions(db, row, project)
    if management_plan.human_advisor_overdue(db, row, settings):
        chat.deny("advisor_timeout")
    current_step = "opinion" if row.state == "awaiting_opinion" else "reply"
    payload = row.draft if current_step == "opinion" else row.clarification
    return {"id": str(row.id), "state": row.state, "step": current_step,
            "input": payload, "source_refs": row.source_refs,
            "response_schema": management_plan.response_schema(row)}


@router.post("/plan-proposals/{consultation_id}/responses", status_code=202)
def respond_to_consultation(project_id: uuid.UUID, consultation_id: uuid.UUID,
                            body: ConsultationResponse, request: Request,
                            key: str = Header(alias="Idempotency-Key", max_length=255, pattern=r"\S"),
                            principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
                            settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = db.get(Project, project_id, with_for_update=True, populate_existing=True)
    row = db.scalar(select(ManagementConsultation).where(
        ManagementConsultation.id == consultation_id,
        ManagementConsultation.project_id == project_id).with_for_update())
    member = active_membership(db, participant_id=actor, scope_kind="project", scope_id=project_id)
    if project is None or row is None or member is None:
        chat.deny("not_found", 404)
    if principal.participant.kind != "human":
        chat.deny("human_response_required", 403)
    if actor not in (row.lead_id, row.advisor_id):
        chat.deny("not_found", 404)
    guard, replay = idempotency.begin(db, principal=principal, request=request, key=key,
                                      body=body, ttl_hours=settings.idempotency_ttl_hours)
    if replay:
        db.commit()
        return replay["body"]
    if actor != row.expected_actor_id:
        chat.deny("not_found", 404)
    allowed = evaluate(db, action="management.consult", participant=principal.participant,
                       project_id=project_id, membership=member)
    if allowed.decision != "allow":
        chat.deny(allowed.reason_code)
    management_plan.stop_versions(db, row, project)
    if management_plan.human_advisor_overdue(db, row, settings):
        chat.deny("advisor_timeout")
    step = {"drafting": "draft", "awaiting_opinion": "opinion", "awaiting_initiator": "decide",
            "awaiting_reply": "reply", "awaiting_final": "final"}.get(row.state)
    if step is None:
        chat.deny("management_consultation_wrong_turn")
    response = management_plan.validate_for_step(row, step, body.response)
    management_plan.advance(db, row, project, actor, response, settings)
    result = management_plan.public_state(row)
    idempotency.store(db, guard, status=202, body=result)
    record_audit(db, action="management.consultation.reply", result="allow", actor_participant_id=actor,
                 project_id=project_id, target_type="management_consultation", target_id=str(row.id))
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
        current_plan = management_plan.latest(db, project.id)
        if current_plan and current_plan.state not in ("proposed", "blocked", "cancelled"):
            chat.deny("consultation_active")
        if current:
            chat.deny("turn_active")
        result = evaluate(db, action="management.chat_request",
                          participant=principal.participant, project_id=project_id)
        if result.decision != "allow":
            chat.deny(result.reason_code)
        # The lead colleague's model gets the pictures only if it declares
        # vision; a note or a human reply never invokes the model.
        attachments.require_vision_for_images(db, body.attachment_ids, [project.lead_id])
    message = chat.append(db, thread, actor, body.body)
    # Bind before the schedule/reply branches; a bind failure rolls the
    # transaction back, so the message and the turn never diverge.
    attachments.bind(db, project_id=project_id, message=message,
                     attachment_ids=body.attachment_ids)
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
    chat.notify(db, project_id)
    record_audit(db, action=f"management.turn.{command}", result="allow",
                 actor_participant_id=actor, project_id=project.id,
                 target_type="colleague_run", target_id=str(run.id))
    result = turn_state(db, project, run)
    db.commit()
    return result
