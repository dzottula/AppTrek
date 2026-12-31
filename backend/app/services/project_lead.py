"""Versioned project leadership and shared low-risk commands."""
import uuid

from sqlalchemy import select, update

from app.core.errors import DomainError
from app.models.ai_profile import AIProfile
from app.models.auth import ApiToken
from app.models.gateway import Colleague
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.task import Task
from app.services import tasks
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.stops import check_stop

def deny(code="lead_not_authorized", status=403):
    raise DomainError(status_code=status, reason_code=code, message=code)


def membership(db, project_id, participant_id):
    return db.scalar(select(Membership).where(
        Membership.scope_kind == "project", Membership.scope_id == project_id,
        Membership.participant_id == participant_id,
    ).with_for_update(read=True).execution_options(populate_existing=True))


def check_actor(db, project_id, participant_id):
    stop = check_stop(db, project_id=project_id, participant_id=participant_id, lock=True)
    if stop:
        deny(stop, 409)
    actor = db.get(Participant, participant_id, populate_existing=True)
    if not actor or actor.archived_at is not None:
        deny()
    return actor


def check_owner(db, project_id, owner_id):
    owner = check_actor(db, project_id, owner_id)
    project = db.get(Project, project_id, populate_existing=True)
    member = membership(db, project_id, owner_id)
    if (owner.kind != "human" or project.status != "active" or not member
            or member.archived_at is not None or member.role != "owner"):
        deny()


def lock_project(db, project_id):
    project = db.get(Project, project_id, populate_existing=True, with_for_update=True)
    if not project or project.status != "active":
        deny("inactive_project", 409)
    return project


def set_assignment(db, project, participant_id):
    """Apply a validated lead assignment and revoke credentials bound to the old one."""
    project.lead_id = participant_id
    project.lead_version += 1
    db.execute(update(ApiToken).where(
        ApiToken.project_id == project.id,
        ApiToken.lead_participant_id.is_not(None),
        ApiToken.revoked_at.is_(None),
    ).values(revoked_at=utcnow()))


def eligible(db, project_id, participant_id, expected=None):
    member = membership(db, project_id, participant_id)
    if not member or member.archived_at or member.role not in ("member", "admin", "owner"):
        deny("lead_membership_conflict", 409)
    # DOG-01.5 H2: canonical order Colleague -> Participant. The AI card (if
    # any) is locked before the stop/participant rows so this path can never
    # hold the participant row while a lifecycle change holds the colleague
    # card (or vice versa).
    colleague = db.scalar(select(Colleague).where(Colleague.participant_id == participant_id)
                          .with_for_update(read=True).execution_options(populate_existing=True))
    person = check_actor(db, project_id, participant_id)
    kind = person.kind
    if kind == "ai":
        if not colleague or colleague.status != "active":
            deny("invalid_candidate", 409)
        kind = colleague.kind
    if kind not in ("human", "external", "internal") or (expected and kind != expected):
        deny("invalid_candidate", 409)
    return person


def require_assignment(db, project_id, actor_id, version, kind):
    current = lock_project(db, project_id)
    if not version or current.lead_version != version or current.lead_id != actor_id:
        deny("stale_assignment", 409)
    return eligible(db, project_id, actor_id, kind)


def protect(db, who, project_id=None, *, lock=True):
    """Check again after locking the candidate, without locking Project twice.

    eligible() holds the candidate card/participant FOR SHARE until commit.
    After waiting for it, a fresh READ COMMITTED query sees a completed
    transfer. Taking a project lock here would invert the transfer order.
    """
    if not who:
        return
    query = select(Project.id).where(Project.lead_id == who, Project.status == "active")
    if project_id:
        query = query.where(Project.id == project_id)
    if db.scalar(query.with_for_update() if lock else query):
        deny("transfer_lead_first", 409)
    advisors = select(Project.id).where(Project.advisor_id == who, Project.status == "active")
    if project_id:
        advisors = advisors.where(Project.id == project_id)
    if db.scalar(advisors.with_for_update() if lock else advisors):
        deny("transfer_advisor_first", 409)


def provision(db, project, issuer, now, request_id, ip):
    lock_project(db, project.id)
    check_owner(db, project.id, issuer.id)
    if not project.lead_id:
        deny("lead_required", 409)
    actor = eligible(db, project.id, project.lead_id, "external")
    record_audit(db, action="lead.delegate", result="allow", actor_participant_id=issuer.id,
                 project_id=project.id, target_type="participant", target_id=str(actor.id),
                 request_id=request_id, ip=ip, details={"version": project.lead_version})
    return actor.id


def authorize(db, principal, now):
    if principal.scopes != {"lead:manage"}:
        deny()
    lock_project(db, principal.project_id)
    token = db.get(ApiToken, principal.token.id, populate_existing=True, with_for_update={"read": True})
    if (not token or token.revoked_at or not token.expires_at or token.expires_at <= now
            or token.scopes != ["lead:manage"] or not token.lead_participant_id or token.assignment_id):
        deny()
    check_owner(db, token.project_id, token.participant_id)
    return require_assignment(db, token.project_id, token.lead_participant_id, token.lead_version, "external")


def card(task):
    return {"id": str(task.id), "number": task.number, "title": task.title,
            "state": task.state, "version": task.version, "risk": task.risk,
            "formality": task.formality, "created_by": str(task.created_by),
            "assignee": str(task.assignee_participant_id) if task.assignee_participant_id else None}


def context(db, actor, project_id, task_id):
    team = db.execute(select(Participant.id, Participant.display_name, Participant.kind,
                             Membership.role, Participant.stopped)
                      .join(Membership, Participant.id == Membership.participant_id)
                      .where(Membership.scope_kind == "project", Membership.scope_id == project_id,
                             Membership.archived_at.is_(None), Participant.archived_at.is_(None))
                      .order_by(Participant.handle)).mappings()
    result = {"project_id": project_id, "actor_id": actor.id, "handle": actor.handle,
              "persona": (db.get(AIProfile, actor.id).persona if db.get(AIProfile, actor.id) else ""), "team": [dict(m) for m in team]}
    if task_id:
        task = scoped_task(db, project_id, task_id, lock=False)
        task, _ = tasks.get_task_for_actor(db, actor=actor, task_id=task.id)
        spec = tasks.execution_revision(db, task.id)
        result["task"] = dict(card(task), description=task.description)
        result["spec"] = ({"id": spec.id, "number": spec.number, "body": spec.body,
                           "criteria": spec.criteria} if spec else None)
    return result


def scoped_task(db, project_id, task_id, lock):
    stmt = select(Task).where(Task.project_id == project_id, Task.id == task_id,
                              Task.archived_at.is_(None))
    task = db.scalar(stmt.with_for_update() if lock else stmt)
    if not task:
        deny("not_found", 404)
    return task


def command(db, token, actor, body, now, request_id, ip):
    args = dict(db=db, actor=actor, now=now, request_id=request_id, ip=ip)
    if body.action == "create":
        task = tasks.create_task(**args, project_id=token.project_id, title=body.title,
                                 description=body.description, risk="low", autonomy="a1", formality="l1")
    else:
        if body.action == "start":
            link = membership(db, token.project_id, body.assignee_id)
            if not link or link.archived_at or link.role == "viewer" or actor.id == body.assignee_id:
                deny("invalid_assignee")
            # DOG-01.5 H2: canonical order Colleague -> Participant -> Task.
            # The assignee's AI card (if any) is locked before their
            # participant row and before the task row is taken below.
            db.execute(select(Colleague)
                       .where(Colleague.participant_id == body.assignee_id)
                       .with_for_update().execution_options(populate_existing=True))
            person = check_actor(db, token.project_id, body.assignee_id)
            if person.kind == "system":
                deny("invalid_assignee")
        task = scoped_task(db, token.project_id, body.task_id, lock=True)
        if task.risk != "low" or task.formality != "l1" or task.autonomy != "a1":
            deny("outside_lead_profile")
        task = tasks.run_command(**args, task_id=task.id, command=body.action,
                                 expected_version=body.version,
                                 assignee_participant_id=body.assignee_id, reason=None)
    record_audit(db, action="lead." + body.action, result="allow", actor_participant_id=actor.id,
                 project_id=token.project_id, target_type="task", target_id=str(task.id),
                 request_id=request_id, ip=ip, details={"token_id": str(token.id) if token.id else None,
                                                       "version": token.lead_version,
                                                       "issuer_id": str(token.participant_id)})
    return {"task": card(task), "actor_id": str(actor.id), "project_id": str(token.project_id)}


def direct(db, actor, body, version, now, request_id, ip):
    from types import SimpleNamespace
    scope = SimpleNamespace(project_id=body.project_id, lead_version=version, id=None, participant_id=actor.id)
    return command(db, scope, actor, body, now, request_id, ip)
