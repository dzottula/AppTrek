"""Accept a precise submission while keeping the publication gate for Done."""

import uuid

from sqlalchemy import select

from app.core.errors import DomainError
from app.models.work import Approval, Assignment, Run, Submission
from app.services import tasks
from app.services.auth import utcnow
from app.services.outbox import record_event
from app.services.specs import execution_revision


SUBJECT_KIND = "result_acceptance"


def history(db, task_id):
    return select(Approval).where(
        Approval.task_id == task_id,
        Approval.subject_kind == SUBJECT_KIND,
    ).order_by(Approval.created_at.desc(), Approval.id.desc())


def active_decision(db, task_id, submission_id):
    return db.scalar(history(db, task_id).where(
        Approval.invalidated_at.is_(None),
        Approval.subject_snapshot["submission_id"].astext == str(submission_id),
    ).limit(1))


def current_result(db, task, spec_id):
    return db.execute(
        select(Submission, Assignment)
        .join(Run, Run.id == Submission.run_id)
        .join(Assignment, Assignment.id == Run.assignment_id)
        .where(
            Submission.task_id == task.id,
            Submission.spec_revision_id == spec_id,
            Submission.team_revision == task.team_revision,
            Assignment.task_id == task.id,
            Assignment.released_at.is_(None),
            Assignment.role == "assignee",
        )
        .order_by(Submission.created_at.desc(), Submission.id.desc())
        .limit(1)
    ).one_or_none()


def knowledge_decisions(db, task, approvals, submissions, reviews):
    """Expose joined task facts without approval text or closed sources."""
    spec_id = task.approved_spec_revision_id
    current = current_result(db, task, spec_id) if spec_id is not None else None
    current_id = current[0].id if current and task.state in ("in_review", "done") else None
    by_submission = {str(row.id): row for row in submissions}
    by_review = {str(row.id): row for row in reviews}
    now = utcnow()
    result = []
    for approval in approvals:
        if approval.subject_kind != SUBJECT_KIND or approval.decision != "approve":
            continue
        subject = approval.subject_snapshot or {}
        submission = by_submission.get(subject.get("submission_id"))
        review = by_review.get(subject.get("review_id"))
        if submission is None or review is None or review.submission_id != submission.id or review.verdict != "approve":
            continue
        run = db.get(Run, submission.run_id)
        if run is None or run.assignment_id is None:
            continue
        expected = {
            "task_id": str(task.id), "submission_id": str(submission.id),
            "spec_revision_id": str(submission.spec_revision_id),
            "assignment_id": str(run.assignment_id), "review_id": str(review.id),
        }
        if any(subject.get(key) != value for key, value in expected.items()):
            continue
        result.append({
            "id": str(approval.id), **expected, "created_at": approval.created_at.isoformat(),
            "active": (
                submission.id == current_id and approval.invalidated_at is None
                and (approval.expires_at is None or approval.expires_at > now)
            ),
        })
    return result


def accept(
    db, *, actor, task_id, expected_version, submission_id, review_id, reason,
    limitations, now, request_id=None, ip=None,
):
    task, membership = tasks._load_task(db, actor=actor, task_id=task_id, lock=False)
    tasks._enforce_policy(
        db, action="approve", actor=actor, project_id=task.project_id, task=task,
        audit_action="task.result_accepted", target_type="task", target_id=task.id,
        request_id=request_id, ip=ip, membership=membership,
    )
    task, membership = tasks._load_task(db, actor=actor, task_id=task_id, lock=True)
    tasks._enforce_policy(
        db, action="approve", actor=actor, project_id=task.project_id, task=task,
        audit_action="task.result_accepted", target_type="task", target_id=task.id,
        request_id=request_id, ip=ip, membership=membership,
    )
    if task.archived_at is not None or task.state not in ("in_review", "done"):
        raise tasks._invalid_transition("result acceptance requires a task in review")
    spec = execution_revision(db, task.id)
    pending = current_result(db, task, spec.id) if spec else None
    if pending is None or pending[0].id != submission_id:
        raise tasks._evidence_conflict("stale_submission", "the result is no longer current")
    submission, assignment = pending
    if actor.id in {assignment.participant_id, submission.executor_participant_id or submission.created_by}:
        raise DomainError(status_code=403, reason_code="independent_acceptance_required",
                          message="an executor cannot accept their own result")
    existing = active_decision(db, task.id, submission.id)
    if existing is not None:
        if (existing.approver_participant_id == actor.id
                and existing.comment == reason
                and existing.subject_snapshot["limitations"] == limitations
                and (review_id is None or existing.subject_snapshot["review_id"] == str(review_id))):
            return existing
        raise tasks._evidence_conflict("result_already_accepted", "a decision already exists for this result")
    if task.state != "in_review":
        raise tasks._invalid_transition("result acceptance requires a task in review")
    if task.version != expected_version:
        raise tasks._stale_version()
    if task.team is not None:
        tasks._team_snapshot(db, task.project_id, task.complexity, task.team, complete=True)
    tasks._check_evidence_gate(db, task=task, submission=submission)
    tasks._check_unresolved_reviews(db, task=task, submission=submission)
    independent = tasks.independent_approving_review(db, task, submission, review_id)
    if independent is None:
        raise tasks._invalid_transition("result acceptance requires an independent approving review")
    subject = {
        "task_id": str(task.id), "spec_revision_id": str(spec.id),
        "assignment_id": str(assignment.id), "submission_id": str(submission.id),
        "review_id": str(independent),
    }
    approval = Approval(
        id=uuid.uuid4(), task_id=task.id, kind="review", decision="approve",
        approver_participant_id=actor.id, created_at=now, comment=reason,
        subject_kind=SUBJECT_KIND, subject_snapshot={**subject, "limitations": limitations},
    )
    version = task.version
    task.version += 1
    task.updated_at = now
    db.add(approval)
    tasks._record_event(
        db, task=task, from_state=task.state, to_state=task.state, command="result_accepted",
        actor_id=actor.id, version_before=version, version_after=task.version,
        now=now, reason=reason, spec_revision_id=spec.id,
    )
    tasks._audit(
        db, action="task.result_accepted", result="allow", actor_id=actor.id, project_id=task.project_id,
        target_type="task", target_id=task.id, request_id=request_id, ip=ip,
        details={**subject, "approval_id": str(approval.id)},
    )
    record_event(
        db, aggregate_type="task", aggregate_id=task.id, event_type="task.result_accepted",
        project_id=task.project_id, payload={**subject, "approval_id": str(approval.id), "version": task.version},
        now=now,
    )
    return approval
