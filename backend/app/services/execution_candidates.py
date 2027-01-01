"""Project members the task manager can consider for an assignment."""

from sqlalchemy import func, or_, select

from app.models.gateway import Colleague
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.task import Task
from app.models.work import Assignment


def eligible_members(project_id):
    load = (
        select(func.count(Assignment.id)).join(Task, Task.id == Assignment.task_id)
        .where(Assignment.participant_id == Participant.id, Assignment.released_at.is_(None),
               Task.project_id == project_id, Task.archived_at.is_(None), Task.state != "done")
        .correlate(Participant).scalar_subquery()
    )
    return (
        select(Participant.id, Participant.display_name, Membership.role, Colleague.kind,
               Participant.kind.label("participant_kind"), Colleague.external_harness,
               load.label("active_assignments"))
        .join(Membership, Membership.participant_id == Participant.id)
        .outerjoin(Colleague, Colleague.participant_id == Participant.id)
        .where(
            Membership.scope_kind == "project",
            Membership.scope_id == project_id,
            Membership.archived_at.is_(None),
            Membership.role != "viewer",
            Participant.archived_at.is_(None),
            Participant.stopped.is_(False),
            Participant.kind.in_(("human", "ai")),
            or_(Colleague.id.is_(None), Colleague.status == "active"),
        )
    )
