"""Export an assigned task and record the owner's manual delivery."""

from sqlalchemy import select

from app.models.repository import RepositoryBinding
from app.models.work import Assignment, TaskEvent
from app.services import management_chat, tasks
from app.services.context import assignment_markdown
from app.services.outbox import record_event
from app.services.specs import execution_revision


def _subject(db, task):
    if task.archived_at is not None or task.state != "in_progress":
        raise tasks._invalid_transition("manual delivery requires an active task")
    assignment = db.scalar(select(Assignment).where(
        Assignment.task_id == task.id,
        Assignment.released_at.is_(None),
        Assignment.role == "assignee",
    ))
    spec = execution_revision(db, task.id)
    if assignment is None or spec is None or task.approved_spec_revision_id != spec.id:
        raise tasks._invalid_transition("manual delivery requires an assignment and approved specification")
    if assignment.claim_spec_revision_id not in (None, spec.id):
        raise tasks._evidence_conflict("stale_spec", "refresh the claim before delivering a replacement specification")
    return assignment, spec


def package(db, actor, task_id):
    task, _ = tasks.get_task_for_actor(db, actor=actor, task_id=task_id)
    project, _ = management_chat.access(db, task.project_id, actor.id, owner=True)
    assignment, spec = _subject(db, task)
    repository = db.scalar(select(RepositoryBinding).where(
        RepositoryBinding.project_id == project.id, RepositoryBinding.is_enabled.is_(True),
    ))
    return {
        "task_version": task.version, "assignment_id": str(assignment.id),
        "spec_revision_id": str(spec.id),
        "markdown": assignment_markdown(db, task, assignment, spec, repository),
    }


def confirm(db, *, actor, task_id, expected_version, assignment_id, spec_revision_id, now,
            request_id=None, ip=None):
    task, membership = tasks._load_task(db, actor=actor, task_id=task_id, lock=False)
    management_chat.access(db, task.project_id, actor.id, owner=True, lock=True)
    tasks._enforce_policy(
        db, action="start", actor=actor, project_id=task.project_id, task=task,
        audit_action="assignment.manual_delivery", target_type="task", target_id=task.id,
        request_id=request_id, ip=ip, membership=membership,
    )
    task, _ = tasks._load_task(db, actor=actor, task_id=task_id, lock=True)
    assignment, spec = _subject(db, task)
    if (assignment.id, spec.id) != (assignment_id, spec_revision_id):
        raise tasks._evidence_conflict("stale_assignment", "export the current assignment package")
    existing = db.scalar(select(TaskEvent).where(
        TaskEvent.task_id == task.id, TaskEvent.command == "assignment_delivered",
        TaskEvent.reason == str(assignment.id), TaskEvent.spec_revision_id == spec.id,
    ).limit(1))
    if existing is not None:
        return existing
    if task.version != expected_version:
        raise tasks._stale_version()
    event = tasks._record_event(
        db, task=task, from_state=task.state, to_state=task.state, command="assignment_delivered",
        actor_id=actor.id, version_before=task.version, version_after=task.version,
        now=now, reason=str(assignment.id), spec_revision_id=spec.id,
    )
    tasks._audit(
        db, action="assignment.manual_delivery", result="allow", actor_id=actor.id, project_id=task.project_id,
        target_type="assignment", target_id=assignment.id, request_id=request_id, ip=ip,
        details={"spec_revision_id": str(spec.id), "task_id": str(task.id)},
    )
    record_event(db, aggregate_type="task", aggregate_id=task.id, event_type="assignment.manual_delivery",
                 project_id=task.project_id, payload={"task_id": str(task.id), "assignment_id": str(assignment.id),
                 "spec_revision_id": str(spec.id), "event_id": str(event.id)}, now=now)
    return event
