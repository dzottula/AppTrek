"""Safe project activity and task execution projections of existing records."""

from sqlalchemy import select

from app.models.audit import AuditEvent
from app.models.gateway import Colleague
from app.models.management import ManagementDecision, PlanRevision
from app.models.participant import Participant
from app.models.task import Task
from app.models.work import Assignment, AssignmentBlocker, Run, Submission, TaskEvent
from app.services.harness import assignment_state
from app.services import result_acceptance
from app.services.specs import execution_revision_id
from app.services.task_dependencies import blocking_predecessors


_TASK_EVENTS = {
    "assignment_delivered": "delivered",
    "submission": "submitted",
    "submit_review": "review_started",
    "review": "reviewed",
    "request_changes": "changes_requested",
    "approve": "closed",
    "result_accepted": "accepted",
    "reviewer_assigned": "reviewer_assigned",
    "structure_changed": "structure_changed",
    "links_changed": "structure_changed",
}


def project_activity(db, project_id, show_plan):
    activity = []

    def add(id, kind, at, actor, **target):
        activity.append((at, id, actor, kind, target))

    for row in db.scalars(
        select(TaskEvent).join(Task).where(
            Task.project_id == project_id, TaskEvent.command.in_(_TASK_EVENTS),
        ).order_by(TaskEvent.at.desc(), TaskEvent.id.desc()).limit(60)
    ):
        kind = _TASK_EVENTS[row.command]
        add(str(row.id), kind, row.at, row.actor_participant_id, task_id=str(row.task_id))

    for row in db.scalars(
        select(AuditEvent).where(
            AuditEvent.project_id == project_id, AuditEvent.result == "allow",
            AuditEvent.action.in_(("task.create", "direction.created")),
            AuditEvent.target_type.in_(("task", "direction")),
        ).order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc()).limit(60)
    ):
        if row.action == "task.create":
            add(str(row.id), "decomposed" if row.details.get("parent_task_id") else "task_created",
                row.occurred_at, row.actor_participant_id, task_id=row.target_id)
        else:
            add(str(row.id), "direction_created", row.occurred_at, row.actor_participant_id,
                direction_id=row.target_id)

    for row, task_id in db.execute(
        select(AuditEvent, Assignment.task_id)
        .join(Assignment, AuditEvent.target_id == Assignment.id.cast(AuditEvent.target_id.type))
        .join(Task, Task.id == Assignment.task_id)
        .where(
            AuditEvent.project_id == project_id, Task.project_id == project_id,
            AuditEvent.result == "allow", AuditEvent.target_type == "assignment",
            AuditEvent.action.in_(("assignment.claim", "assignment.blocker", "assignment.work_started")),
        ).order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc()).limit(60)
    ):
        kind = {"assignment.claim": "received", "assignment.blocker": "blocked",
                "assignment.work_started": "work_started"}[row.action]
        add(str(row.id), kind, row.occurred_at, row.actor_participant_id, task_id=str(task_id))

    for row in db.scalars(
        select(Assignment).join(Task).where(Task.project_id == project_id)
        .order_by(Assignment.assigned_at.desc(), Assignment.id.desc()).limit(60)
    ):
        add(str(row.id), "assigned", row.assigned_at, row.assigned_by, task_id=str(row.task_id))

    if show_plan:
        for row in db.scalars(
            select(ManagementDecision).join(PlanRevision).where(
                PlanRevision.project_id == project_id, ManagementDecision.operation == "activate",
                ManagementDecision.outcome == "approve",
            ).order_by(ManagementDecision.created_at.desc(), ManagementDecision.id.desc()).limit(60)
        ):
            add(str(row.id), "plan_approved", row.created_at, row.actor_id)

    latest = sorted(activity, key=lambda item: (item[0], item[1]), reverse=True)[:60]
    actors = dict(db.execute(select(Participant.id, Participant.display_name)
                             .where(Participant.id.in_({item[2] for item in latest if item[2]}))).all())
    return [{"id": id, "kind": kind, "at": at.isoformat(), "actor": actors.get(actor), **target}
            for at, id, actor, kind, target in latest]


def execution(db, task, now, *, show_blocker_details):
    assignment = db.scalar(select(Assignment).where(
        Assignment.task_id == task.id, Assignment.released_at.is_(None),
    ))
    blockers = list(db.scalars(select(AssignmentBlocker).where(
        AssignmentBlocker.assignment_id == assignment.id, AssignmentBlocker.resolved_at.is_(None),
    ).order_by(AssignmentBlocker.created_at, AssignmentBlocker.id))) if assignment else []
    predecessors = blocking_predecessors(db, task)
    runs = list(db.scalars(select(Run).where(Run.task_id == task.id)
                           .order_by(Run.started_at.desc(), Run.id.desc()).limit(30)))
    last = db.scalar(select(TaskEvent.command).where(
        TaskEvent.task_id == task.id,
        TaskEvent.command.in_(("start", "request_changes", "submission", "submit_review", "reopen")),
    ).order_by(TaskEvent.at.desc(), TaskEvent.version_after.desc()).limit(1))
    current_submission_id = db.scalar(
        select(Submission.id).join(Run, Run.id == Submission.run_id).where(
            Submission.task_id == task.id,
            Submission.spec_revision_id == select(execution_revision_id()).where(
                Task.id == task.id,
            ).scalar_subquery(),
            Run.assignment_id == assignment.id,
            Submission.team_revision == task.team_revision,
        ).order_by(Submission.created_at.desc(), Submission.id.desc()).limit(1)
    ) if assignment is not None else None
    accepted = current_submission_id and result_acceptance.active_decision(db, task.id, current_submission_id)
    if task.state == "done" or (task.state == "in_review" and accepted):
        state = "accepted"
    elif blockers or predecessors:
        state = "blocked"
    elif task.state == "in_review":
        state = "reviewing"
    elif last == "request_changes" and not (
        assignment and assignment_state(assignment, now) == "claimed" and assignment.work_started_at
    ):
        state = "changes_requested"
    elif current_submission_id and last == "submission":
        state = "submitted"
    elif assignment is not None:
        colleague_kind = db.scalar(select(Colleague.kind).where(
            Colleague.participant_id == assignment.participant_id,
        ))
        if assignment_state(assignment, now) == "claimed":
            state = "running" if assignment.work_started_at is not None else "received"
        elif colleague_kind == "external":
            state = "awaiting_claim"
        else:
            state = "assigned"
    else:
        state = "assigned" if (task.team or {}).get("coder") else "unassigned"
    return {
        "state": state,
        "assignment_id": str(assignment.id) if assignment and show_blocker_details else None,
        "blockers": [{"id": str(blocker.id), "reason": blocker.reason} for blocker in blockers]
        if show_blocker_details else [],
        "blocked_by": [str(id) for id in predecessors],
        "claimed_at": assignment.claimed_at.isoformat() if assignment and assignment.claimed_at else None,
        "runs": [{
            "id": str(run.id), "kind": run.kind, "started_at": run.started_at.isoformat(),
            "finished_at": run.finished_at.isoformat() if run.finished_at else None,
            "outcome": run.outcome,
        } for run in runs],
    }
