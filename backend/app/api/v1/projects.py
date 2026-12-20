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
    MembershipUpsertRequest,
    ProjectFunctionsRequest,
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
    rows = db.execute(
        select(Membership).where(
            Membership.scope_kind == "project",
            Membership.scope_id == project_id,
            Membership.archived_at.is_(None),
        ).order_by(Membership.created_at, Membership.participant_id)
    ).scalars()
    return {"members": [membership_dict(m) for m in rows]}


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
    record_audit(
        db,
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
