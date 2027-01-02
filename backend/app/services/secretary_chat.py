"""The project knowledge assistant channel: the owner talks to Dasha.

Dasha is the single system secretary (``colleague.is_system_secretary``).
Each project owns exactly one ``discussion.kind = 'secretary'`` channel,
separate from the ordinary, management and strategy histories. The owner
writes; every message schedules one existing ``colleague_turn`` run answered
by the secretary through the shared colleague runtime. Since KNOW-04.2 §5.3
both reading and driving are limited to the project owner: the owner may
assign Dasha materials of closed channels, and answers, history, proposals
and source labels would otherwise leak them to the lead.
"""
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.models.collab import Discussion
from app.models.colleague_runtime import ColleagueRun, ColleagueRunStop
from app.models.gateway import Colleague
from app.models.instance_settings import InstanceSettings
from app.models.membership import Membership
from app.models.project import Project
from app.services import colleague_runtime as runtime, jobs
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.management_chat import ACTIVE, deny
from app.services.membership import active_membership
from app.services.outbox import record_event

CHANNEL_KIND = "secretary"
CHANNEL_TITLE = "Project knowledge assistant"
EVENT = "secretary.channel_changed"


def notify(db, project_id):
    record_event(db, project_id=project_id, aggregate_type="project",
                 aggregate_id=project_id, event_type=EVENT)


def access(db, project_id, actor_id, *, lock=False):
    """Only the project owner may read or drive the channel (KNOW-04.2 §5.3).

    Everybody else — including the project lead — gets 404: answers, history,
    proposals and source labels may cite closed-channel materials the lead
    must not see through Dasha.
    """
    if lock:
        db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = db.get(Project, project_id, populate_existing=True, with_for_update=lock)
    member = active_membership(db, participant_id=actor_id, scope_kind="project", scope_id=project_id)
    if project is None or member is None or member.role == "viewer":
        deny("not_found", 404)
    is_owner = member.role == "owner" and project.owner_participant_id == actor_id
    if not is_owner:
        deny("not_found", 404)
    return project, is_owner


def owner_project_ids(actor_id):
    """Projects whose ``secretary.channel_changed`` events the participant
    may receive: owners only, mirroring ``access`` (KNOW-04.2 §5.3)."""
    return select(Project.id).join(Membership, Membership.scope_id == Project.id).where(
        Membership.scope_kind == "project", Membership.participant_id == actor_id,
        Membership.archived_at.is_(None), Membership.role == "owner",
        Project.owner_participant_id == actor_id,
    )


def channel(db, project_id):
    return db.scalar(select(Discussion).where(
        Discussion.project_id == project_id, Discussion.kind == CHANNEL_KIND))


def open_channel(db, project, actor_id):
    discussion = channel(db, project.id)
    if discussion is None:
        if project.status != "active":
            deny("inactive_project")
        # Serialize creation: two concurrent openers would otherwise race the
        # partial unique index instead of receiving the same channel.
        db.scalar(select(Project).where(Project.id == project.id).with_for_update())
        discussion = Discussion(project_id=project.id, kind=CHANNEL_KIND,
                                title=CHANNEL_TITLE, created_by=actor_id, task_id=None)
        db.add(discussion)
        db.flush()
    return discussion


def secretary(db):
    return db.scalar(select(Colleague).where(Colleague.is_system_secretary.is_(True)))


def append(db, discussion, author, body, meta=None, action="secretary.message"):
    message = runtime._append_message(db, discussion_id=discussion.id, author_id=author,
                                      body=body, meta=meta or {}, now=utcnow())
    record_audit(db, action=action, result="allow", actor_participant_id=author,
                 project_id=discussion.project_id, target_type="discussion", target_id=str(discussion.id))
    notify(db, discussion.project_id)
    return message


def current_run(db, discussion):
    return db.scalar(select(ColleagueRun).where(
        ColleagueRun.discussion_id == discussion.id, ColleagueRun.status.in_(ACTIVE)
    ).order_by(ColleagueRun.created_at.desc()).limit(1))


def request_stop(db, *, project_id, run, actor_id) -> bool:
    """KNOW-04.2 F1: record a per-run stop switch.

    True when it was newly inserted. Idempotent: a repeated stop for the same
    run conflicts on the primary key and inserts nothing. The plain row is
    committed by the endpoint while the worker still holds the ``colleague_run``
    row FOR UPDATE — that is why the table has no foreign key (see the model).
    """
    stmt = (pg_insert(ColleagueRunStop)
            .values(run_id=run.id, project_id=project_id,
                    requested_at=utcnow(), requested_by=actor_id)
            .on_conflict_do_nothing(index_elements=["run_id"])
            .returning(ColleagueRunStop.run_id))
    return db.execute(stmt).scalar_one_or_none() is not None


def schedule(db, project, discussion, message, settings):
    """Queue one secretary turn for the owner's trigger message."""
    secretary_row = secretary(db)
    if (secretary_row is None or secretary_row.status != "active"
            or secretary_row.kind != "internal"):
        deny("secretary_unavailable")
    if current_run(db, discussion):
        deny("turn_in_progress")
    moment = utcnow()
    run = ColleagueRun(project_id=project.id, discussion_id=discussion.id,
                       trigger_message_id=message.id, colleague_id=secretary_row.id,
                       secretary_version=secretary_row.seat_version, status="queued",
                       steps=0, created_at=moment, updated_at=moment)
    db.add(run)
    db.flush()
    job = jobs.enqueue_job(
        db,
        kind="colleague_turn",
        payload={"run_id": str(run.id)},
        now=moment,
    )
    # Link the job like management_chat.queue does, so the channel view can
    # report the turn generation and a worker interruption.
    run.management_job_id = job.id
    db.flush()
    return run
