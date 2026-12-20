"""Owner delegation to an external AI. No internal model configuration or calls."""
import uuid

from sqlalchemy import select, text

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
from app.services.membership import is_instance_admin, upsert_membership
from app.services.stops import check_stop

PERSONA = ("Codex · внешний руководитель проекта. Планирует работу, назначает исполнителей "
           "и отслеживает блокировки. Для приёмки требуется независимое решение.")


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


def check_identity(db, actor):
    profile = db.get(AIProfile, actor.id)
    if (actor.kind != "ai" or actor.handle != "codex" or not profile
            or profile.model_config != {"runtime": "external_codex"}
            or db.scalar(select(Colleague.id).where(Colleague.participant_id == actor.id))):
        deny("codex_identity_conflict", 409)


def provision(db, project, issuer, now, request_id, ip):
    check_owner(db, project.id, issuer.id)
    db.execute(text("SELECT pg_advisory_xact_lock(hashtext('external_lead:codex'))"))
    actor = db.scalar(select(Participant).where(Participant.handle == "codex"))
    created = actor is None
    if created:
        if not is_instance_admin(db, issuer.id):
            deny("instance_admin_required")
        if db.scalar(select(Colleague.id).where(Colleague.handle == "codex")):
            deny("codex_identity_conflict", 409)
        actor = Participant(id=uuid.uuid4(), kind="ai", handle="codex", display_name="Codex")
        db.add(actor)
        db.flush()
        db.add(AIProfile(participant_id=actor.id, persona=PERSONA,
                         model_config={"runtime": "external_codex"}))
        db.flush()
    else:
        check_identity(db, check_actor(db, project.id, actor.id))
    link = membership(db, project.id, actor.id)
    if not link:
        upsert_membership(db, participant_id=actor.id, scope_kind="project",
                          scope_id=project.id, role="member", now=now)
    elif link.archived_at is not None or link.role != "member":
        deny("lead_membership_conflict", 409)
    record_audit(db, action="lead.delegate", result="allow", actor_participant_id=issuer.id,
                 project_id=project.id, target_type="participant", target_id=str(actor.id),
                 request_id=request_id, ip=ip, details={"new_identity": created, "new_member": not link})
    return actor.id


def authorize(db, principal, now):
    if principal.scopes != {"lead:manage"}:
        deny()
    token = db.get(ApiToken, principal.token.id, populate_existing=True, with_for_update={"read": True})
    if (not token or token.revoked_at or not token.expires_at or token.expires_at <= now
            or token.scopes != ["lead:manage"] or not token.lead_participant_id or token.assignment_id):
        deny()
    check_owner(db, token.project_id, token.participant_id)
    actor = check_actor(db, token.project_id, token.lead_participant_id)
    check_identity(db, actor)
    member = membership(db, token.project_id, actor.id)
    if not member or member.archived_at or member.role != "member":
        deny()
    return actor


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
              "persona": db.get(AIProfile, actor.id).persona, "team": [dict(m) for m in team]}
    if task_id:
        task = scoped_task(db, project_id, task_id, lock=False)
        task, _ = tasks.get_task_for_actor(db, actor=actor, task_id=task.id)
        spec = tasks._latest_spec(db, task.id)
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
        task = scoped_task(db, token.project_id, body.task_id, lock=True)
        if task.risk != "low" or task.formality != "l1" or task.autonomy != "a1":
            deny("outside_lead_profile")
        if body.action == "start":
            link = membership(db, token.project_id, body.assignee_id)
            if not link or link.archived_at or link.role == "viewer" or actor.id == body.assignee_id:
                deny("invalid_assignee")
            person = check_actor(db, token.project_id, body.assignee_id)
            if person.kind == "system":
                deny("invalid_assignee")
        task = tasks.run_command(**args, task_id=task.id, command=body.action,
                                 expected_version=body.version,
                                 assignee_participant_id=body.assignee_id, reason=None)
    record_audit(db, action="lead." + body.action, result="allow", actor_participant_id=actor.id,
                 project_id=token.project_id, target_type="task", target_id=str(task.id),
                 request_id=request_id, ip=ip, details={"token_id": str(token.id),
                                                       "issuer_id": str(token.participant_id)})
    return {"task": card(task), "actor_id": str(actor.id), "project_id": str(token.project_id)}
