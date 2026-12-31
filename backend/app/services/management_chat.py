"""Project conversation and single-turn delivery."""
import uuid

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import Discussion, Message
from app.models.colleague_runtime import ColleagueRun
from app.models.gateway import Colleague, ColleagueRevision, ModelRun
from app.models.instance_settings import InstanceSettings
from app.models.management import ManagementConsultation, ManagementTaskBatch
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.task import Task
from app.services import colleague_runtime as runtime, context, gateway, jobs, plan_chat
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.membership import active_membership
from app.services.outbox import record_event
from app.services.stops import check_stop

JOB_KIND = "management_turn"
ACTIVE = ("queued", "running")
PRIVATE_EVENT = "management.channel_changed"
STRATEGY_KIND = "strategy"
TASK_MANAGEMENT_KIND = "task_management"
STRATEGY_TARGETS = ("lead", "advisor")
STRATEGY_TITLES = {"management": "Project management", "strategy": "Project strategy",
                   TASK_MANAGEMENT_KIND: "Task management"}


def deny(code, status=409):
    raise DomainError(status_code=status, reason_code=code, message=code)


def notify(db, project_id):
    record_event(db, project_id=project_id, aggregate_type="project",
                 aggregate_id=project_id, event_type=PRIVATE_EVENT)


def visible_project_ids(actor_id):
    return select(Project.id).join(Membership, Membership.scope_id == Project.id).where(
        Membership.scope_kind == "project", Membership.participant_id == actor_id,
        Membership.archived_at.is_(None), Membership.role != "viewer",
        or_(Project.lead_id == actor_id,
            and_(Project.owner_participant_id == actor_id, Membership.role == "owner")),
    )


def access(db, project_id, actor_id, *, lock=False, owner=False):
    if lock:
        db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = db.get(Project, project_id, populate_existing=True, with_for_update=lock)
    member = active_membership(db, participant_id=actor_id, scope_kind="project", scope_id=project_id)
    if project is None or member is None or member.role == "viewer":
        deny("not_found", 404)
    is_owner = member.role == "owner" and project.owner_participant_id == actor_id
    if not is_owner and (owner or project.lead_id != actor_id):
        deny("not_found", 404)
    return project, is_owner


def channel(db, project_id, kind="management", task_id=None):
    return db.scalar(select(Discussion).where(
        Discussion.project_id == project_id, Discussion.kind == kind, Discussion.task_id == task_id))


def open_channel(db, project, actor_id, kind="management", task_id=None):
    discussion = channel(db, project.id, kind, task_id)
    if discussion is None:
        if project.status != "active":
            deny("inactive_project")
        discussion = Discussion(project_id=project.id, kind=kind, task_id=task_id,
                                title=STRATEGY_TITLES.get(kind, "Project management"),
                                created_by=actor_id)
        db.add(discussion)
        db.flush()
    return discussion


def append(db, discussion, author, body, meta=None, action="management.message"):
    message = runtime._append_message(db, discussion_id=discussion.id, author_id=author,
                                      body=body, meta=meta or {}, now=utcnow())
    record_audit(db, action=action, result="allow", actor_participant_id=author,
                 project_id=discussion.project_id, target_type="discussion", target_id=str(discussion.id))
    notify(db, discussion.project_id)
    return message


def saved_result(db, run):
    return db.scalar(select(ModelRun).where(ModelRun.management_run_id == run.id))


def queue(db, run, settings):
    run.management_job_id = jobs.enqueue_job(
        db, kind=JOB_KIND, payload={"run_id": str(run.id)},
        max_attempts=settings.management_chat_requests,
    ).id
    run.status = "queued"
    run.error_code = None


def current_run(db, discussion):
    return db.scalar(select(ColleagueRun).where(
        ColleagueRun.discussion_id == discussion.id, ColleagueRun.status.in_(ACTIVE)
    ).order_by(ColleagueRun.created_at.desc()).limit(1))


def active_runs(db, discussion):
    return list(db.scalars(select(ColleagueRun).where(
        ColleagueRun.discussion_id == discussion.id, ColleagueRun.status.in_(ACTIVE)
    ).order_by(ColleagueRun.created_at, ColleagueRun.id)))


def schedule(db, project, discussion, message, settings):
    colleague = db.scalar(select(Colleague).where(Colleague.participant_id == project.lead_id))
    run = ColleagueRun(project_id=project.id, discussion_id=discussion.id,
                      trigger_message_id=message.id, lead_version=project.lead_version,
                      colleague_id=colleague.id if colleague else None)
    db.add(run)
    db.flush()
    if project.lead_id is None:
        run.status, run.error_code = "blocked", "lead_missing"
    elif colleague is None:
        participant = db.get(Participant, project.lead_id)
        if participant is None or participant.kind != "human":
            run.status, run.error_code = "blocked", "delivery_unavailable"
    elif colleague.kind == "internal" and colleague.status == "active":
        queue(db, run, settings)
    else:
        run.status, run.error_code = "blocked", "delivery_unavailable"
    return run


def strategy_actor_id(project, target):
    return project.lead_id if target == "lead" else project.advisor_id


def expected_actor(project, run):
    """Participant whose answer the run is expected to produce."""
    if run.strategy_target == "advisor":
        return project.advisor_id
    return project.lead_id


def schedule_strategy(db, project, discussion, message, settings, target):
    """Address one strategy message to the project lead or technical advisor."""
    participant_id = strategy_actor_id(project, target)
    colleague = (db.scalar(select(Colleague).where(Colleague.participant_id == participant_id))
                 if participant_id else None)
    run = ColleagueRun(project_id=project.id, discussion_id=discussion.id,
                       trigger_message_id=message.id, lead_version=project.lead_version,
                       advisor_version=project.advisor_version, strategy_target=target,
                       colleague_id=colleague.id if colleague else None)
    db.add(run)
    db.flush()
    participant = db.get(Participant, participant_id) if participant_id else None
    if participant is None or participant.archived_at is not None or participant.stopped:
        run.status, run.error_code = "blocked", "participant_unavailable"
    elif participant.kind == "human":
        run.status, run.error_code = "blocked", "human_participant"
    elif colleague is None:
        run.status, run.error_code = "blocked", "delivery_unavailable"
    elif colleague.kind == "internal" and colleague.status == "active":
        queue(db, run, settings)
    else:
        run.status, run.error_code = "blocked", "delivery_unavailable"
    return run


def _check_strategy_turn(db, project, run):
    thread = db.get(Discussion, run.discussion_id)
    if (thread is None or thread.kind not in (STRATEGY_KIND, TASK_MANAGEMENT_KIND)
            or thread.project_id != project.id or thread.archived_at is not None
            or run.strategy_target not in STRATEGY_TARGETS):
        deny("stale_strategy_turn")
    if thread.kind == TASK_MANAGEMENT_KIND:
        task = db.get(Task, thread.task_id, populate_existing=True) if thread.task_id else None
        if task is None or task.project_id != project.id or task.archived_at is not None:
            deny("stale_task_context")
        if run.lead_version != project.lead_version:
            deny("stale_assignment")
    if run.strategy_target == "lead":
        expected, version = project.lead_id, run.lead_version
    else:
        expected, version = project.advisor_id, run.advisor_version
    current = project.lead_version if run.strategy_target == "lead" else project.advisor_version
    if expected is None or version != current:
        deny("stale_assignment")
    if project.status != "active":
        deny("inactive_project")
    trigger = db.get(Message, run.trigger_message_id)
    if (trigger is None or trigger.discussion_id != thread.id or trigger.hidden_at or trigger.moderated_at
            or trigger.author_participant_id != project.owner_participant_id):
        deny("stale_owner_request")
    for actor in (trigger.author_participant_id, expected):
        member = active_membership(db, participant_id=actor, scope_kind="project", scope_id=project.id)
        if member is None or member.role == "viewer":
            deny("not_a_member")
        stop = check_stop(db, project_id=project.id, participant_id=actor, lock=True)
        if stop:
            deny(stop)
    return trigger


def check_turn(db, project, run):
    if run.strategy_target:
        return _check_strategy_turn(db, project, run)
    if run.management_consultation_id is not None:
        row = db.get(ManagementConsultation, run.management_consultation_id, populate_existing=True)
        target = db.get(Colleague, run.colleague_id) if run.colleague_id else None
        if (row is None or row.project_id != project.id or row.lead_id != project.lead_id
                or row.lead_version != project.lead_version or row.advisor_id != project.advisor_id
                or row.advisor_version != project.advisor_version
                or row.state in ("proposed", "blocked", "cancelled")
                or target is None or row.expected_actor_id != target.participant_id):
            deny("stale_management_consultation")
        from app.services import management_plan
        management_plan.stop_versions(db, row, project)
        trigger = db.get(Message, run.trigger_message_id)
        if trigger is None or trigger.hidden_at or trigger.moderated_at:
            deny("stale_management_consultation")
        return trigger
    if project.lead_id is None or project.lead_version != run.lead_version:
        deny("stale_assignment")
    if project.status != "active":
        deny("inactive_project")
    trigger = db.get(Message, run.trigger_message_id)
    if (trigger is None or trigger.hidden_at or trigger.moderated_at
            or trigger.author_participant_id != project.owner_participant_id):
        deny("stale_owner_request")
    for actor in (trigger.author_participant_id, project.lead_id):
        member = active_membership(db, participant_id=actor, scope_kind="project", scope_id=project.id)
        if member is None or member.role == "viewer":
            deny("not_a_member")
        stop = check_stop(db, project_id=project.id, participant_id=actor, lock=True)
        if stop:
            deny(stop)
    if run.management_batch_id:
        from app.services import task_batches
        batch = db.get(ManagementTaskBatch, run.management_batch_id, populate_existing=True)
        if batch is None or batch.state != "preparing" or trigger.current_revision_number != 1:
            deny("task_batch_closed")
        task_batches.check_current(db, project, batch)
        if task_batches.inventory(db, project.id, batch.revision_id) != batch.input["inventory"]:
            deny("stale_batch_inventory")
    return trigger


def _locked_turn(db, run_id, job_id, lease):
    # Project serializes role changes, owner commands and result publication.
    initial = db.get(ColleagueRun, run_id)
    if initial is None:
        deny("not_found", 404)
    db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = db.get(Project, initial.project_id, with_for_update=True, populate_existing=True)
    jobs.renew_lease(db, job_id=job_id, **lease, extend_seconds=60)
    run = db.get(ColleagueRun, run_id, with_for_update=True, populate_existing=True)
    if run.management_job_id != job_id or run.status not in ACTIVE:
        return project, None
    if run.colleague_id:
        db.scalar(select(Colleague).where(Colleague.id == run.colleague_id)
                  .with_for_update(read=True).execution_options(populate_existing=True))
    return project, run


def _delivery(db, project, run, settings):
    trigger = check_turn(db, project, run)
    colleague = db.get(Colleague, run.colleague_id, populate_existing=True)
    expected_participant = (db.get(ManagementConsultation, run.management_consultation_id).expected_actor_id
                            if run.management_consultation_id else expected_actor(project, run))
    if (colleague is None or colleague.status != "active" or colleague.kind != "internal"
            or colleague.participant_id != expected_participant):
        deny("delivery_unavailable")
    revision = gateway.active_revision(db, colleague.id)
    if revision is None or (run.revision_id and run.revision_id != revision.id):
        deny("config_changed")
    config, provider, snapshot, error = runtime._take_snapshot(db, run=run, revision=revision, now=utcnow())
    if error or runtime._config_hash(revision, config, provider) != run.config_hash:
        deny(error or "config_changed")
    if provider.kind == plan_chat.KIND:
        # Recheck persisted consent under the lock. Gateway checks the
        # transport session separately, outside this transaction.
        plan_chat.authorize(db, settings, run, provider.id, publishing=True, check_session=False)
    return trigger, colleague, revision, config, provider, snapshot


def handle_job(db: Session, job, *, settings):
    """Commit dispatch before network I/O and fence the final write by lease."""
    run_id = uuid.UUID(job.payload["run_id"])
    job_id = job.id
    lease = dict(worker_id=job.lease_owner, lease_epoch=job.lease_epoch)
    project, run = _locked_turn(db, run_id, job_id, lease)

    def done():
        jobs.succeed_job(db, job_id=job_id, **lease)

    if run is None:
        done()
        return
    error = None
    try:
        # A saved result is handled by the same checks as a fresh response.
        recorded = saved_result(db, run)
        if recorded is None and run.dispatch_at is None:
            trigger, colleague, revision, config, provider, snapshot = _delivery(db, project, run, settings)
            thread = db.get(Discussion, run.discussion_id)
            limit = min(int(snapshot["params"]["context_window"] or config.context_window),
                        gateway.context_limit(config))
            reserve = gateway.assembly_reserve(config, provider, settings, revision.max_tokens)
            if run.management_consultation_id:
                from app.services import management_plan
                row = db.get(ManagementConsultation, run.management_consultation_id)
                messages, manifest_items = management_plan.model_messages(row, run.management_step, revision)
                _, overflow = context.build_step_manifest(
                    db, run=run, step=1, messages=messages, tools=None, revision=revision,
                    settings=settings, now=utcnow(), token_limit=limit, answer_reserve=reserve,
                    source_items=manifest_items)
            elif run.management_batch_id:
                from app.services import task_batches
                batch = db.get(ManagementTaskBatch, run.management_batch_id)
                messages = task_batches.model_messages(batch, revision, settings)
                _, overflow = context.build_step_manifest(
                    db, run=run, step=1, messages=messages, tools=None, revision=revision,
                    settings=settings, now=utcnow(), token_limit=limit, answer_reserve=reserve)
            else:
                manifest, messages = context.build_context(
                    db, run=run, colleague=colleague, revision=revision, discussion=thread,
                    trigger_message=trigger, settings=settings, now=utcnow(), token_limit=limit,
                    answer_reserve=reserve)
                overflow = manifest is None or manifest.token_estimate > limit
            if overflow:
                deny("context_overflow")
            run.status = "running"
            # Prepare can be repeated after an interruption before dispatch.
            db.commit()

            def dispatch():
                project_at_send, sending = _locked_turn(db, run_id, job_id, lease)
                if sending is None or sending.dispatch_at is not None:
                    db.rollback()
                    deny("turn_stopped")
                _delivery(db, project_at_send, sending, settings)
                sending.dispatch_at = utcnow()
                jobs.renew_lease(db, job_id=job_id, **lease,
                                 extend_seconds=max(120, 4 * provider.timeout_seconds + 60))
                db.commit()

            try:
                gateway.complete(
                    db, settings=settings, actor_id=None, colleague_id=colleague.id,
                    project_id=project.id, purpose="chat", messages=messages,
                    chat_run=run, snapshot=snapshot, transport=runtime._transport_override,
                    before_dispatch=dispatch, management_run_id=run_id)
            except DomainError as exc:
                db.rollback()
                error = exc.reason_code

            project, run = _locked_turn(db, run_id, job_id, lease)
            if run is None:
                done()
                return
            recorded = saved_result(db, run)

        if recorded is not None and recorded.management_answer:
            trigger, *_ = _delivery(db, project, run, settings)
            if run.management_consultation_id:
                from app.services import management_plan
                row = db.get(ManagementConsultation, run.management_consultation_id, with_for_update=True)
                response = management_plan.validate_for_step(row, run.management_step, recorded.management_answer)
                # Keep the Gateway journal, but discard a partially applied protocol step.
                with db.begin_nested():
                    management_plan.advance(db, row, project, row.expected_actor_id, response, settings)
            elif run.management_batch_id:
                from app.services import task_batches
                batch = db.get(ManagementTaskBatch, run.management_batch_id, with_for_update=True)
                with db.begin_nested():
                    task_batches.publish(db, project, batch, recorded.management_answer, settings)
                    result = append(db, db.get(Discussion, run.discussion_id), project.lead_id,
                                    f"Task batch {batch.id}: {batch.state}")
                    run.response_message_id = result.id
            elif run.strategy_target == "lead":
                from app.services import management_actions

                thread = db.get(Discussion, run.discussion_id)
                result = management_actions.publish(db, project, thread, run, trigger,
                                                    recorded.management_answer, settings)
                run.response_message_id = result.id
            else:
                result = append(db, db.get(Discussion, run.discussion_id),
                                expected_actor(project, run), recorded.management_answer)
                run.response_message_id = result.id
            run.steps = 1
            run.status, run.error_code = "completed", None
        else:
            run.status = "blocked"
            run.error_code = (recorded.error_code or "empty_response") if recorded else (
                error or ("delivery_unknown" if run.dispatch_at else "delivery_unavailable"))
            if run.management_consultation_id:
                row = db.get(ManagementConsultation, run.management_consultation_id, with_for_update=True)
                if row is not None and row.state not in ("proposed", "cancelled"):
                    row.state, row.error_code = "blocked", run.error_code
    except DomainError as exc:
        # Fencing errors are handled by the worker, never committed here.
        if exc.reason_code == "stale_lease":
            raise
        run.status, run.error_code = "blocked", exc.reason_code
        if run.management_consultation_id:
            row = db.get(ManagementConsultation, run.management_consultation_id, with_for_update=True)
            if row is not None and row.state not in ("proposed", "cancelled"):
                row.state, row.error_code = "blocked", exc.reason_code
    if run.management_batch_id and run.status == "blocked":
        batch = db.get(ManagementTaskBatch, run.management_batch_id, with_for_update=True)
        if batch and batch.state == "preparing":
            batch.state, batch.error_code = "blocked", run.error_code
    record_audit(db, action="management.turn.finish", result="allow" if run.status == "completed" else "deny",
                 project_id=run.project_id, target_type="colleague_run", target_id=str(run.id),
                 reason=run.error_code)
    notify(db, run.project_id)
    done()
