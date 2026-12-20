"""Pulse votes on tasks (one formal vote per human participant).

Votes are allowed only for tasks in ``idea`` or ``planned``. A repeated create
is idempotent: it returns the existing vote instead of duplicating it. A vote
is removed with an explicit delete. Access requires active project membership.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import TaskVote
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.task import Task
from app.services.audit import record_audit
from app.services.membership import active_membership
from app.services.outbox import record_event

VOTABLE_STATES = frozenset({"idea", "planned"})
READ_ROLES = frozenset({"owner", "admin", "member", "viewer"})
WRITE_ROLES = frozenset({"owner", "admin", "member"})


def _not_found(kind: str = "task") -> DomainError:
    return DomainError(
        status_code=404,
        reason_code="not_found",
        message=f"{kind} not found",
        reasons=[
            {
                "check": "authorization",
                "decision": "deny",
                "reason_code": "not_a_member",
                "message": f"{kind} not found or not accessible",
            }
        ],
    )


def _invalid_state(message: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="invalid_state",
        message=message,
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "invalid_state",
                "message": message,
            }
        ],
    )


def _load_task(
    db: Session, *, actor_id: uuid.UUID, task_id: uuid.UUID, lock: bool = False
) -> tuple[Task, Membership]:
    stmt = select(Task).where(Task.id == task_id)
    if lock:
        stmt = stmt.with_for_update()
    task = db.execute(stmt).scalar_one_or_none()
    if task is None:
        raise _not_found()
    membership = active_membership(
        db,
        participant_id=actor_id,
        scope_kind="project",
        scope_id=task.project_id,
    )
    if membership is None:
        raise _not_found()
    return task, membership


def _require_voter(actor: Participant, membership: Membership) -> None:
    if actor.kind != "human":
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a human participant may cast a formal vote",
        )
    if membership.role not in WRITE_ROLES:
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="participant role does not permit voting",
        )


def _audit(
    db: Session,
    *,
    action: str,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    task_id: uuid.UUID,
    request_id: str | None,
    ip: str | None,
    details: dict | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result="allow",
        actor_participant_id=actor_id,
        target_type="task",
        target_id=str(task_id),
        project_id=project_id,
        request_id=request_id,
        ip=ip,
        details=details,
    )


def cast_vote(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    weight: int,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[TaskVote, bool]:
    task, membership = _load_task(db, actor_id=actor.id, task_id=task_id, lock=True)
    _require_voter(actor, membership)
    if task.state not in VOTABLE_STATES:
        raise _invalid_state(
            "votes are allowed only for tasks in idea or planned state"
        )

    existing = db.execute(
        select(TaskVote).where(
            TaskVote.task_id == task.id,
            TaskVote.participant_id == actor.id,
        )
    ).scalar_one_or_none()
    if existing is not None:
        return existing, False

    vote = TaskVote(
        id=uuid.uuid4(),
        task_id=task.id,
        participant_id=actor.id,
        weight=weight,
        created_at=now,
    )
    db.add(vote)
    db.flush()
    _audit(
        db,
        action="vote.create",
        actor_id=actor.id,
        project_id=task.project_id,
        task_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"weight": weight},
    )
    record_event(
        db,
        aggregate_type="vote",
        aggregate_id=vote.id,
        event_type="vote.cast",
        project_id=task.project_id,
        payload={
            "task_id": str(task.id),
            "vote_id": str(vote.id),
            "participant_id": str(actor.id),
            "weight": weight,
        },
        now=now,
    )
    db.flush()
    return vote, True


def remove_vote(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    request_id: str | None = None,
    ip: str | None = None,
) -> None:
    task, membership = _load_task(db, actor_id=actor.id, task_id=task_id, lock=True)
    if membership.role not in WRITE_ROLES or actor.kind != "human":
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="participant role does not permit voting",
        )

    vote = db.execute(
        select(TaskVote).where(
            TaskVote.task_id == task.id,
            TaskVote.participant_id == actor.id,
        )
    ).scalar_one_or_none()
    if vote is None:
        raise _not_found("vote")

    db.delete(vote)
    db.flush()
    _audit(
        db,
        action="vote.delete",
        actor_id=actor.id,
        project_id=task.project_id,
        task_id=task.id,
        request_id=request_id,
        ip=ip,
    )
    record_event(
        db,
        aggregate_type="vote",
        aggregate_id=vote.id,
        event_type="vote.removed",
        project_id=task.project_id,
        payload={
            "task_id": str(task.id),
            "vote_id": str(vote.id),
            "participant_id": str(actor.id),
        },
    )
    db.flush()


def list_votes(
    db: Session, *, actor: Participant, task_id: uuid.UUID
) -> tuple[list[tuple[TaskVote, Participant]], int]:
    task, _membership = _load_task(
        db, actor_id=actor.id, task_id=task_id, lock=False
    )
    rows = list(
        db.execute(
            select(TaskVote, Participant)
            .join(Participant, Participant.id == TaskVote.participant_id)
            .where(TaskVote.task_id == task.id)
            .order_by(TaskVote.created_at, TaskVote.id)
        ).all()
    )
    total = db.execute(
        select(func.coalesce(func.sum(TaskVote.weight), 0)).where(
            TaskVote.task_id == task.id
        )
    ).scalar_one()
    return rows, int(total)
