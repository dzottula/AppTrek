"""Project membership management.

Only the project owner/administrator of the corresponding project may manage
its team. An instance administrator without project membership is denied.
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.schemas import (
    RoleChange, LeadCommand,
    MembershipUpsertRequest,
    ProjectFunctionsRequest,
    ProjectTeamRequest,
    ProjectArchiveRequest,
    ProjectCreateRequest,
    ProjectOwnerTransferRequest,
)
from app.api.v1.serializers import membership_dict, project_dict
from app.core.logging import request_id_var
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.services.audit import record_audit
from app.services import management, project_lead as lead
from app.models.gateway import Colleague, ColleagueRevision, ModelConfig
from app.models.instance_settings import InstanceSettings
from app.policy.engine import latest_policy
from app.services.stops import check_stop
from app.services.auth import utcnow
from app.services.membership import (
    PROJECT_ROLES,
    active_membership,
    active_project_owner,
    archive_membership,
    find_membership,
    is_instance_admin,
    is_project_admin,
    project_exists,
    upsert_membership,
)
from app.services.projects import (
    archive_project as archive_project_service,
    create_project as create_project_service,
    get_project_for_member,
    list_projects_for,
    promote_project_member_to_owner,
    transfer_project_owner,
)

router = APIRouter()


def _require_project_admin(
    db: Session, principal: Principal, project_id: uuid.UUID
) -> None:
    if not project_exists(db, project_id):
        raise HTTPException(status_code=404, detail="project not found")
    if not is_project_admin(
        db, participant_id=principal.participant_id, project_id=project_id
    ):
        raise HTTPException(
            status_code=403, detail="project administrator role required"
        )


def _require_project_member(
    db: Session, principal: Principal, project_id: uuid.UUID
) -> None:
    if not project_exists(db, project_id):
        raise HTTPException(status_code=404, detail="project not found")
    membership = active_membership(
        db,
        participant_id=principal.participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    if membership is None:
        raise HTTPException(status_code=403, detail="project membership required")


def _audit(
    db: Session,
    request: Request,
    *,
    action: str,
    result: str,
    actor,
    project_id: uuid.UUID,
    target,
    details=None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor,
        details=details,
        target_type="membership",
        target_id=str(target),
        project_id=project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


@router.get("/projects/{project_id}/members")
def list_project_members(
    project_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:read")
    _require_project_member(db, principal, project_id)
    current_revision = (
        select(ColleagueRevision.id)
        .where(ColleagueRevision.colleague_id == Colleague.id)
        .order_by(ColleagueRevision.revision_number.desc())
        .limit(1)
        .correlate(Colleague)
        .scalar_subquery()
    )
    rows = db.execute(
        select(Membership, Colleague.kind, Colleague.external_model, ModelConfig.model_id)
        .select_from(Membership)
        .outerjoin(Colleague, Colleague.participant_id == Membership.participant_id)
        .outerjoin(ColleagueRevision, ColleagueRevision.id == current_revision)
        .outerjoin(ModelConfig, ModelConfig.id == ColleagueRevision.model_config_id)
        .where(
            Membership.scope_kind == "project",
            Membership.scope_id == project_id,
            Membership.archived_at.is_(None),
        )
        .order_by(Membership.created_at, Membership.participant_id)
    )
    members = []
    for member, kind, external_model, model_id in rows:
        name = external_model if kind == "external" else model_id
        source = "declared" if kind == "external" else "configured"
        members.append({
            **membership_dict(member),
            "model": {"name": name, "source": source} if name else None,
        })
    return {"members": members}


@router.get("/projects/{project_id}/colleague-catalog")
def list_project_colleague_catalog(project_id: uuid.UUID, principal: Principal = Depends(get_principal), db: Session = Depends(get_db)) -> dict:
    enforce_scope(principal, "projects:members:read")
    _require_project_admin(db, principal, project_id)
    from app.models.gateway import Colleague
    rows = list(db.execute(select(Colleague).order_by(Colleague.created_at, Colleague.id)).scalars())
    return {"colleagues": [_colleague_catalog_entry(c) for c in rows]}


def _colleague_catalog_entry(c) -> dict:
    """DOG-01.5 R2: only the data needed to pick a colleague and show its
    state — identity (id/participant_id), name, handle, avatar, kind and
    status. Persona, model/provider configuration, personal connections,
    other projects' private data and executor-infrastructure details are
    never part of this projection."""
    return {
        "id": str(c.id),
        "name": c.name,
        "handle": c.handle,
        "portrait_path": c.portrait_path,
        "kind": c.kind,
        "status": c.status,
        "participant_id": str(c.participant_id) if c.participant_id else None,
    }


@router.put("/projects/{project_id}/functions")
def set_functions(
    project_id: uuid.UUID,
    body: ProjectFunctionsRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:write")
    _require_project_admin(db, principal, project_id)
    project = db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    if project.status == "archived" or check_stop(db, project_id=project_id, participant_id=principal.participant_id):
        raise HTTPException(status_code=403, detail="project or participant inactive")
    members = db.scalars(select(Membership).where(
        Membership.scope_kind == "project", Membership.scope_id == project_id,
        Membership.archived_at.is_(None),
    ).with_for_update().execution_options(populate_existing=True)).all()
    _require_project_admin(db, principal, project_id)
    current = {m.participant_id: m.functions for m in members}
    if current != body.expected or current.keys() != body.functions.keys():
        raise HTTPException(status_code=409, detail="project team changed")
    for member in members:
        functions = list(dict.fromkeys(body.functions[member.participant_id]))
        if functions != member.functions:
            _audit(db, request, action="project.member.functions", result="allow",
                   actor=principal.participant_id, project_id=project_id,
                   target=member.participant_id,
                   details={"before": member.functions, "after": functions})
            member.functions = functions
    db.commit()
    return {"members": [membership_dict(m) for m in members]}


@router.put("/projects/{project_id}/team")
def save_project_team(
    project_id: uuid.UUID,
    body: ProjectTeamRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:write")
    _require_project_admin(db, principal, project_id)
    if principal.auth_kind != "session":
        lead.deny()
    actor = principal.participant_id
    db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = lead.lock_project(db, project_id)
    _require_project_admin(db, principal, project_id)
    lead.check_actor(db, project_id, actor)
    policy = latest_policy(db, project_id)
    if (body.lead_version, body.advisor_version, body.policy_version) != (
        project.lead_version, project.advisor_version, policy.version if policy else 0
    ):
        lead.deny("stale_management_settings", 409)

    active = {m.participant_id: m for m in db.scalars(select(Membership).where(
        Membership.scope_kind == "project", Membership.scope_id == project_id,
        Membership.archived_at.is_(None),
    ).order_by(Membership.participant_id).with_for_update().execution_options(populate_existing=True))}
    current = {pid: {"role": m.role, "functions": m.functions} for pid, m in active.items()}
    if current != {pid: member.model_dump() for pid, member in body.expected.items()}:
        lead.deny("stale_project_team", 409)
    if not active.keys() <= body.members.keys():
        lead.deny("invalid_project_team", 422)
    if {pid for pid, member in body.members.items() if member.role == "owner"} != {
        pid for pid, member in active.items() if member.role == "owner"
    }:
        lead.deny("management_owner_required")
    if body.lead_id is not None and body.lead_id == body.advisor_id:
        lead.deny("management_role_conflict", 409)

    lead_changed = project.lead_id != body.lead_id
    advisor_changed = project.advisor_id != body.advisor_id
    if lead_changed or advisor_changed:
        management.authorize_change(db, project_id, principal.participant)
    for pid in (body.lead_id, body.advisor_id):
        if pid is not None and (pid not in body.members or body.members[pid].role == "viewer"):
            lead.deny("lead_membership_conflict", 409)

    changes = {pid: member for pid, member in body.members.items()
               if member.model_dump() != current.get(pid)}
    for pid, member in sorted(changes.items()):
        previous = active.get(pid)
        if previous is None or set(member.functions) - set(previous.functions) or member.role != previous.role:
            colleague = db.scalar(select(Colleague).where(Colleague.participant_id == pid)
                                  .with_for_update(read=True).execution_options(populate_existing=True))
            lead.check_actor(db, project_id, pid)
            if colleague is not None and colleague.status != "active":
                lead.deny("invalid_candidate", 409)
        if member.role != "viewer":
            active[pid] = upsert_membership(db, participant_id=pid, scope_kind="project",
                                           scope_id=project_id, role=member.role, now=utcnow())

    if lead_changed and body.lead_id is not None:
        lead.eligible(db, project_id, body.lead_id)
    if advisor_changed and body.advisor_id is not None:
        lead.eligible(db, project_id, body.advisor_id)

    previous_lead, previous_advisor = project.lead_id, project.advisor_id
    if advisor_changed:
        project.advisor_id = body.advisor_id
        project.advisor_version += 1
    if lead_changed:
        lead.set_assignment(db, project, body.lead_id)
    for pid, member in changes.items():
        if member.role == "viewer":
            active[pid] = upsert_membership(db, participant_id=pid, scope_kind="project",
                                           scope_id=project_id, role="viewer", now=utcnow())
        active[pid].functions = list(dict.fromkeys(member.functions))
        _audit(db, request, action="project.member.matrix", result="allow", actor=actor,
               project_id=project_id, target=pid,
               details={"before": current.get(pid), "after": member.model_dump()})
    for changed, role, before, after in (
        (lead_changed, "lead", previous_lead, body.lead_id),
        (advisor_changed, "advisor", previous_advisor, body.advisor_id),
    ):
        if changed:
            record_audit(db, action=f"management.{role}.assign", result="allow",
                         actor_participant_id=actor, project_id=project_id,
                         target_type="project", target_id=str(project_id),
                         request_id=request_id_var.get(), ip=client_ip(request),
                         details={"previous": str(before) if before else None,
                                  "candidate": str(after) if after else None})
    if changes or lead_changed or advisor_changed:
        management.notify_change(db, project)
    db.commit()
    return {"members": [membership_dict(m) for m in active.values()]}


@router.post("/projects/{project_id}/members", status_code=201)
def add_project_member(
    project_id: uuid.UUID,
    body: MembershipUpsertRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:write")
    _require_project_admin(db, principal, project_id)
    if body.role not in PROJECT_ROLES:
        raise HTTPException(status_code=422, detail="invalid project role")

    project = db.execute(
        select(Project).where(Project.id == project_id).with_for_update()
    ).scalar_one()
    _require_project_admin(db, principal, project_id)
    if project.status == "archived" or check_stop(
        db, project_id=project_id, participant_id=principal.participant_id
    ):
        raise HTTPException(status_code=403, detail="project or participant inactive")
    participant = db.get(Participant, body.participant_id)
    if participant is None:
        raise HTTPException(status_code=404, detail="participant not found")
    if participant.archived_at is not None:
        raise HTTPException(status_code=400, detail="participant is archived")
    from app.models.gateway import Colleague
    colleague = db.execute(select(Colleague).where(Colleague.participant_id == participant.id)).scalar_one_or_none()
    if colleague is not None and colleague.status != "active":
        raise HTTPException(status_code=409, detail="colleague is not active")

    now = utcnow()
    existing = find_membership(
        db,
        participant_id=body.participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    if body.require_new or body.initial_function is not None:
        if existing and existing.archived_at is None:
            raise HTTPException(status_code=409, detail="already a project member")
        if body.role == "owner":
            raise HTTPException(status_code=422, detail="use owner transfer")
    if body.expected_role is not None and (
        existing is None or existing.archived_at is not None
        or existing.role != body.expected_role
        or existing.functions != body.expected_functions
    ):
        raise HTTPException(status_code=409, detail="project member changed")
    if (
        existing is not None
        and existing.archived_at is None
        and existing.role == "owner"
    ):
        if body.role != "owner":
            raise HTTPException(
                status_code=403,
                detail="the project owner cannot be demoted; transfer ownership",
            )
        membership = existing
    elif body.role == "owner":
        if participant.kind != "human":
            raise HTTPException(
                status_code=422, detail="only a human may own a project"
            )
        owner = active_project_owner(db, project_id)
        if owner is not None and owner.participant_id != participant.id:
            raise HTTPException(
                status_code=409, detail="project already has an owner"
            )
        membership = promote_project_member_to_owner(
            db, project=project, participant=participant, now=now
        )
    else:
        membership = upsert_membership(
            db,
            participant_id=body.participant_id,
            scope_kind="project",
            scope_id=project_id,
            role=body.role,
            now=now,
        )
    if body.initial_function:
        membership.functions = [body.initial_function]
    _audit(
        db,
        request,
        action="project.member.upsert",
        details={"role": membership.role, "functions": membership.functions},
        result="allow",
        actor=principal.participant_id,
        project_id=project_id,
        target=membership.participant_id,
    )
    db.commit()
    return {"member": membership_dict(membership)}


@router.delete("/projects/{project_id}/members/{participant_id}")
def remove_project_member(
    project_id: uuid.UUID,
    participant_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:write")
    _require_project_admin(db, principal, project_id)
    project = db.execute(
        select(Project).where(Project.id == project_id).with_for_update()
    ).scalar_one()
    existing = find_membership(
        db,
        participant_id=participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    if existing is None or existing.archived_at is not None:
        raise HTTPException(status_code=404, detail="membership not found")
    if existing.role == "owner":
        raise HTTPException(
            status_code=403,
            detail="the project owner cannot be removed; transfer ownership",
        )
    membership = archive_membership(
        db,
        participant_id=participant_id,
        scope_kind="project",
        scope_id=project_id,
        now=utcnow(),
    )
    if membership is None:
        raise HTTPException(status_code=404, detail="membership not found")
    _audit(
        db,
        request,
        action="project.member.archive",
        result="allow",
        actor=principal.participant_id,
        project_id=project_id,
        target=participant_id,
    )
    db.commit()
    return {"status": "ok"}


@router.post("/projects/{project_id}/owner-transfer")
def transfer_owner(
    project_id: uuid.UUID,
    body: ProjectOwnerTransferRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:members:write")
    project, membership = transfer_project_owner(
        db,
        actor=principal.participant,
        project_id=project_id,
        new_owner_id=body.participant_id,
        now=utcnow(),
    )
    management.notify_change(db, project)
    _audit(
        db,
        request,
        action="project.owner.transfer",
        result="allow",
        actor=principal.participant_id,
        project_id=project_id,
        target=membership.participant_id,
    )
    db.commit()
    return {
        "project": project_dict(project),
        "member": membership_dict(membership),
    }


@router.post("/projects", status_code=201)
def create_project(
    body: ProjectCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:write")
    project = create_project_service(
        db,
        actor=principal.participant,
        slug=body.slug,
        name=body.name,
        description=body.description,
        now=utcnow(),
    )
    if body.lead_id and body.lead_id != principal.participant_id:
        if principal.auth_kind != "session" or not is_instance_admin(db, principal.participant_id):
            lead.deny()
        lead.check_actor(db, project.id, body.lead_id)
        upsert_membership(db, participant_id=body.lead_id, scope_kind="project",
                          scope_id=project.id, role="member", now=utcnow())
        project.lead_id = lead.eligible(db, project.id, body.lead_id).id
    record_audit(
        db,
        details={"lead": str(project.lead_id), "version": project.lead_version},
        action="project.create",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="project",
        target_id=str(project.id),
        project_id=project.id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"project": project_dict(project)}


@router.get("/projects")
def list_projects(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:read")
    projects = list_projects_for(db, actor=principal.participant)
    instance_admin = is_instance_admin(db, principal.participant_id)
    payload = []
    for project, role in projects:
        item = project_dict(project)
        item["role"] = role
        item["is_instance_admin"] = instance_admin
        payload.append(item)
    return {"projects": payload}


@router.get("/projects/{project_id}")
def get_project(
    project_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:read")
    project, membership = get_project_for_member(
        db, actor=principal.participant, project_id=project_id
    )
    payload = project_dict(project)
    payload["role"] = membership.role
    if principal.auth_kind == "session":
        from app.models.gateway import Colleague
        rows = db.execute(select(Participant, Colleague).join(
            Membership, Membership.participant_id == Participant.id
        ).outerjoin(Colleague, Colleague.participant_id == Participant.id).where(
            Membership.scope_kind == "project", Membership.scope_id == project_id,
            Membership.archived_at.is_(None), Membership.role.in_(("owner","admin","member")),
            Participant.archived_at.is_(None), Participant.kind.in_(("human","ai")),
        ).order_by(Participant.display_name))
        payload["lead_candidates"] = [
            {"id": str(person.id), "name": colleague.name if colleague else person.display_name,
             "kind": colleague.kind if colleague else person.kind,
             "handle": colleague.handle if colleague else person.handle,
             "eligible": not person.stopped and (not colleague or colleague.status == "active")}
            for person,colleague in rows if person.kind == "human" or colleague is not None
        ]
        payload["management"] = management.state(db, project, principal.participant, membership)
    return {"project": payload}


@router.post("/projects/{project_id}/archive")
def archive_project(
    project_id: uuid.UUID,
    body: ProjectArchiveRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:write")
    project = archive_project_service(
        db,
        actor=principal.participant,
        project_id=project_id,
        expected_version=body.expected_version,
        now=utcnow(),
    )
    record_audit(
        db,
        action="project.archive",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="project",
        target_id=str(project.id),
        project_id=project.id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"project": project_dict(project)}


@router.put("/projects/{project_id}/lead")
def transfer_lead(project_id: uuid.UUID, body: RoleChange, request: Request,
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _require_project_admin(db, principal, project_id)
    if principal.auth_kind != "session":
        lead.deny()
    project = lead.lock_project(db, project_id)
    lead.check_owner(db, project_id, principal.participant_id)
    if project.lead_id != body.previous or project.lead_version != body.version:
        record_audit(db, action="lead.transfer", result="deny", actor_participant_id=principal.participant_id,
                     project_id=project_id, reason="stale_assignment", request_id=request_id_var.get(),
                     details={"version":body.version,"previous":str(body.previous),"candidate":str(body.candidate)})
        db.commit()
        lead.deny("stale_assignment", 409)
    if body.candidate == body.previous:
        lead.deny("invalid_candidate", 409)
    if body.candidate == project.advisor_id:
        lead.deny("management_role_conflict", 409)
    lead.set_assignment(db, project, lead.eligible(db, project_id, body.candidate).id)
    management.notify_change(db, project)
    record_audit(db, action="lead.transfer", result="allow", actor_participant_id=principal.participant_id,
                 project_id=project_id, target_type="participant", target_id=str(project.lead_id),
                 details={"previous": str(body.previous) if body.previous else None,
                          "candidate": str(project.lead_id), "version": project.lead_version},
                 request_id=request_id_var.get(), ip=client_ip(request))
    db.commit()
    return {"project": project_dict(project)}


@router.post("/projects/{project_id}/lead/commands")
def human_lead_command(project_id: uuid.UUID, version: int, body: LeadCommand, request: Request,
                       principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _require_project_member(db, principal, project_id)
    if principal.auth_kind != "session" or project_id != body.project_id:
        lead.deny()
    actor = lead.require_assignment(db, project_id, principal.participant_id, version, "human")
    result = lead.direct(db, actor, body, version, utcnow(), request_id_var.get(), client_ip(request))
    db.commit()
    return result
