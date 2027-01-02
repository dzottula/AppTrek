"""Owner delegation for a secretary turn (KNOW-04.1 answer В2).

The owner's trigger message is the only source of authority: every read of
restricted material and every tool call re-derives the delegation from the
live message and the current owner seat. Nothing is persisted — if the owner
changes, hides the request or loses the role, the next check fails and the
turn stops with ``delegation_revoked``.
"""

from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import Discussion, Message
from app.models.gateway import Colleague
from app.models.project import Project
from app.services import membership as membership_service
from app.services.stops import check_stop


def _deny(code: str, status: int = 409) -> DomainError:
    return DomainError(status_code=status, reason_code=code, message=code)


def delegate(db: Session, run) -> uuid.UUID:
    """Return the delegating owner's participant id or raise ``409``.

    Checked on every read and before sending material to the model:
    the run must belong to a live secretary discussion of its project, the
    trigger message must be visible and authored by the current project
    owner, the project must be active, the secretary seat must still be the
    one pinned on the run and no stop switch may be engaged. Rows are
    re-read from the database (``populate_existing``), never from the
    session's identity map, so a mid-turn revocation is always seen.
    """

    discussion = db.execute(
        select(Discussion)
        .where(Discussion.id == run.discussion_id)
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if (
        discussion is None
        or discussion.kind != "secretary"
        or discussion.project_id != run.project_id
    ):
        raise _deny("delegation_revoked")

    project = db.execute(
        select(Project)
        .where(Project.id == run.project_id)
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if project is None or project.status != "active":
        raise _deny("inactive_project")

    trigger = (
        db.execute(
            select(Message)
            .where(Message.id == run.trigger_message_id)
            .execution_options(populate_existing=True)
        ).scalar_one_or_none()
        if run.trigger_message_id
        else None
    )
    if trigger is None or trigger.hidden_at is not None or trigger.moderated_at is not None:
        raise _deny("delegation_revoked")
    owner_id = trigger.author_participant_id
    if owner_id != project.owner_participant_id:
        raise _deny("delegation_revoked")
    member = membership_service.active_membership(
        db, participant_id=owner_id, scope_kind="project", scope_id=project.id
    )
    if member is None or member.role != "owner":
        raise _deny("not_a_member")
    stop = check_stop(db, project_id=project.id, participant_id=owner_id, lock=False)
    if stop is not None:
        raise _deny(stop)

    colleague = (
        db.execute(
            select(Colleague)
            .where(Colleague.id == run.colleague_id)
            .execution_options(populate_existing=True)
        ).scalar_one_or_none()
        if run.colleague_id
        else None
    )
    if colleague is None or colleague.status != "active":
        raise _deny("colleague_disabled")
    if colleague.kind != "internal":
        raise _deny("colleague_external")
    if (
        not colleague.is_system_secretary
        or colleague.seat_version != run.secretary_version
    ):
        raise _deny("stale_assignment")
    return owner_id
