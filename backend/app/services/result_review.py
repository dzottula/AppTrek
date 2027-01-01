"""Review routing and rework decisions tied to an existing submission."""

import uuid

from sqlalchemy import func, select

from app.models.collab import Discussion, Proposal
from app.models.participant import Participant
from app.models.work import TaskEvent
from app.services.execution_candidates import eligible_members


def decisions(task, kind, submission_id):
    return (
        select(Proposal)
        .join(Discussion, Discussion.id == Proposal.discussion_id)
        .where(
            Discussion.project_id == task.project_id,
            Discussion.task_id == task.id,
            Discussion.kind == "task_management",
            Proposal.status == "accepted",
            Proposal.management_action["payload"]["kind"].astext == kind,
            Proposal.management_result["submission_id"].astext == str(submission_id),
        )
        .order_by(Proposal.decided_at.desc(), Proposal.id.desc())
    )


def assigned_reviewer(db, task, submission_id):
    proposal = db.scalar(decisions(task, "assign_reviewer", submission_id).limit(1))
    return uuid.UUID(proposal.management_result["reviewer_id"]) if proposal is not None else None


def eligible_reviewer(db, project, task, submission, participant_id):
    fixed = (task.team or {}).get("reviewer")
    if fixed and str(participant_id) != fixed:
        return None
    excluded = {submission.created_by, submission.executor_participant_id, project.lead_id} - {None}
    return db.execute(eligible_members(project.id).where(
        Participant.id == participant_id, Participant.id.notin_(excluded),
    )).one_or_none()


def revision_count(db, task, spec_id):
    return db.scalar(select(func.count(TaskEvent.id)).where(
        TaskEvent.task_id == task.id, TaskEvent.command == "revision_requested",
        TaskEvent.spec_revision_id == spec_id,
    ))


def instructions(db, task, submission_id):
    proposal = db.scalar(decisions(task, "request_revision", submission_id).limit(1))
    if proposal is None:
        return None
    return proposal.management_action["payload"]["findings"]


def history(db, task, submission_ids):
    if not submission_ids:
        return {}
    rows = db.scalars(select(Proposal).join(Discussion, Discussion.id == Proposal.discussion_id).where(
        Discussion.project_id == task.project_id, Discussion.task_id == task.id,
        Discussion.kind == "task_management", Proposal.status == "accepted",
        Proposal.management_action["payload"]["kind"].astext.in_(("assign_reviewer", "request_revision")),
        Proposal.management_result["submission_id"].astext.in_(str(value) for value in submission_ids),
    ).order_by(Proposal.decided_at.desc(), Proposal.id.desc()))
    values = {}
    for row in rows:
        payload = row.management_action["payload"]
        value = row.management_result["reviewer_id"] if payload["kind"] == "assign_reviewer" else payload["findings"]
        values.setdefault((row.management_result["submission_id"], payload["kind"]), value)
    return values
