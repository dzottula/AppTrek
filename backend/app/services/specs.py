"""Selection of task specifications for execution and review."""

import uuid

from sqlalchemy import case, select
from sqlalchemy.orm import Session

from app.models.collab import Discussion, Message
from app.models.project import Project
from app.models.task import Task
from app.models.work import SpecRevision


def execution_revision_id():
    latest = (
        select(SpecRevision.id)
        .where(SpecRevision.task_id == Task.id)
        .order_by(SpecRevision.number.desc())
        .correlate(Task)
        .limit(1)
        .scalar_subquery()
    )
    return case((Task.spec_state.is_not(None), Task.approved_spec_revision_id), else_=latest)


def execution_revision(db: Session, task_id) -> SpecRevision | None:
    revision_id = db.scalar(select(execution_revision_id()).where(Task.id == task_id))
    if revision_id is None:
        return None
    return db.scalar(select(SpecRevision).where(
        SpecRevision.id == revision_id, SpecRevision.task_id == task_id,
    ))


def visible_management_origin(db, project_id, actor_id, origin):
    """Task access does not by itself grant access to a protected origin."""
    if not origin:
        return None
    project = db.get(Project, project_id)
    if project is None or actor_id not in (project.owner_participant_id, project.lead_id):
        return None
    message = db.scalar(select(Message).join(Discussion, Discussion.id == Message.discussion_id).where(
        Message.id == uuid.UUID(origin["message_id"]),
        Message.discussion_id == uuid.UUID(origin["discussion_id"]),
        Message.current_revision_number == origin["message_revision"],
        Message.hidden_at.is_(None), Message.moderated_at.is_(None),
        Discussion.project_id == project_id, Discussion.archived_at.is_(None),
        Discussion.kind.in_(("strategy", "task_management")),
    ))
    return origin if message is not None else None
