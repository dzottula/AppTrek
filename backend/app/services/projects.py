"""Project lifecycle services.

Creating a project makes the creator its human owner, creates the owner
membership and the first immutable policy revision.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.project_policy import ProjectPolicy
from app.policy.engine import DEFAULT_RULES
from app.services.membership import (
    active_membership,
    find_membership,
    upsert_membership,
)

PROJECT_ADMIN_REQUIRED = "project administrator role required"


def _owner_error(
    status_code: int, reason_code: str, message: str
) -> DomainError:
    return DomainError(
        status_code=status_code,
        reason_code=reason_code,
        message=message,
        reasons=[
            {
                "check": "authorization",
                "decision": "deny",
                "reason_code": reason_code,
                "message": message,
            }
        ],
    )


def _require_ownership_target(
    db: Session, *, new_owner: Participant | None
) -> Participant:
    if new_owner is None:
        raise _owner_error(404, "not_found", "participant not found")
    if new_owner.archived_at is not None:
        raise _owner_error(
            422, "owner_must_be_human", "archived participant cannot own a project"
        )
    if new_owner.kind != "human":
        raise _owner_error(
            422, "owner_must_be_human", "only a human may own a project"
        )
    return new_owner


def promote_project_member_to_owner(
    db: Session,
    *,
    project: Project,
    participant: Participant,
    now: datetime,
) -> Membership:
    """Make ``participant`` the project owner, demoting the previous owner.

    The caller must hold a row lock on the project. Ownership is transferred,
    never duplicated, and ``project.owner_participant_id`` is kept in sync.
    """

    _require_ownership_target(db, new_owner=participant)
    previous = active_membership(
        db,
        participant_id=project.owner_participant_id,
        scope_kind="project",
        scope_id=project.id,
    ) if project.owner_participant_id else None
    if previous is None:
        for membership in db.execute(
            select(Membership).where(
                Membership.scope_kind == "project",
                Membership.scope_id == project.id,
                Membership.role == "owner",
                Membership.archived_at.is_(None),
            )
        ).scalars():
            previous = membership
            break
    if previous is not None and previous.participant_id != participant.id:
        previous.role = "admin"
        db.flush()
    membership = upsert_membership(
        db,
        participant_id=participant.id,
        scope_kind="project",
        scope_id=project.id,
        role="owner",
        now=now,
    )
    project.owner_participant_id = participant.id
    project.updated_at = now
    project.version = project.version + 1
    db.flush()
    return membership


def transfer_project_owner(
    db: Session,
    *,
    actor: Participant,
    project_id: uuid.UUID,
    new_owner_id: uuid.UUID,
    now: datetime,
) -> tuple[Project, Membership]:
    project = db.execute(
        select(Project).where(Project.id == project_id).with_for_update()
    ).scalar_one_or_none()
    if project is None:
        raise _owner_error(404, "not_found", "project not found")
    actor_membership = active_membership(
        db,
        participant_id=actor.id,
        scope_kind="project",
        scope_id=project_id,
    )
    if actor_membership is None or actor_membership.role != "owner":
        raise _owner_error(
            403,
            "owner_transfer_forbidden",
            "only the project owner may transfer ownership",
        )
    new_owner = db.get(Participant, new_owner_id)
    _require_ownership_target(db, new_owner=new_owner)
    if new_owner_id == actor.id:
        membership = find_membership(
            db,
            participant_id=actor.id,
            scope_kind="project",
            scope_id=project_id,
        )
        return project, membership
    membership = promote_project_member_to_owner(
        db, project=project, participant=new_owner, now=now
    )
    return project, membership


def create_project(
    db: Session,
    *,
    actor: Participant,
    slug: str,
    name: str,
    description: str | None,
    now: datetime,
) -> Project:
    if actor.kind != "human":
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a human participant may own a project",
            reasons=[
                {
                    "check": "authorization",
                    "decision": "deny",
                    "reason_code": "insufficient_role",
                    "message": "only a human participant may own a project",
                    "actor_kind": actor.kind,
                }
            ],
        )
    if db.execute(select(Project.id).where(Project.slug == slug)).first() is not None:
        raise DomainError(
            status_code=409,
            reason_code="slug_conflict",
            message="project slug is already taken",
            reasons=[
                {
                    "check": "validation",
                    "decision": "deny",
                    "reason_code": "slug_conflict",
                    "message": "project slug is already taken",
                }
            ],
        )

    project = Project(
        id=uuid.uuid4(),
        slug=slug,
        name=name,
        description=description,
        owner_participant_id=actor.id,
        lead_id=actor.id, lead_version=1,
        status="active",
        version=1,
        created_at=now,
        updated_at=now,
        archived_at=None,
    )
    db.add(project)
    db.flush()

    upsert_membership(
        db,
        participant_id=actor.id,
        scope_kind="project",
        scope_id=project.id,
        role="owner",
        now=now,
    )

    policy = ProjectPolicy(
        id=uuid.uuid4(),
        project_id=project.id,
        version=1,
        rules={risk: dict(cells) for risk, cells in DEFAULT_RULES.items()},
        merge_policy="assisted",
        created_by=actor.id,
        created_at=now,
    )
    db.add(policy)
    db.flush()
    return project


def list_projects_for(
    db: Session, *, actor: Participant
) -> list[tuple[Project, str]]:
    roles = {
        row.scope_id: row.role
        for row in db.execute(
            select(Membership).where(
                Membership.participant_id == actor.id,
                Membership.scope_kind == "project",
                Membership.archived_at.is_(None),
            )
        ).scalars()
        if row.scope_id is not None
    }
    if not roles:
        return []
    stmt = (
        select(Project)
        .where(Project.id.in_(roles))
        .order_by(Project.created_at.desc())
    )
    return [(project, roles[project.id]) for project in db.execute(stmt).scalars()]


def get_project_for_member(
    db: Session, *, actor: Participant, project_id: uuid.UUID
) -> tuple[Project, Membership]:
    project = db.get(Project, project_id)
    membership = (
        active_membership(
            db,
            participant_id=actor.id,
            scope_kind="project",
            scope_id=project_id,
        )
        if project is not None
        else None
    )
    if project is None or membership is None:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="project not found",
            reasons=[
                {
                    "check": "authorization",
                    "decision": "deny",
                    "reason_code": "not_a_member",
                    "message": "project not found or not accessible",
                }
            ],
        )
    return project, membership


def archive_project(
    db: Session,
    *,
    actor: Participant,
    project_id: uuid.UUID,
    expected_version: int,
    now: datetime,
) -> Project:
    project = db.execute(
        select(Project).where(Project.id == project_id).with_for_update()
    ).scalar_one_or_none()
    if project is None:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="project not found",
        )
    membership = active_membership(
        db,
        participant_id=actor.id,
        scope_kind="project",
        scope_id=project_id,
    )
    if membership is None:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="project not found",
        )
    if membership.role not in ("owner", "admin"):
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message=PROJECT_ADMIN_REQUIRED,
        )
    if project.status == "archived":
        raise DomainError(
            status_code=409,
            reason_code="invalid_transition",
            message="project is already archived",
        )
    if project.version != expected_version:
        raise DomainError(
            status_code=409,
            reason_code="stale_version",
            message="project version does not match the expected version",
        )
    project.status = "archived"
    project.archived_at = now
    project.updated_at = now
    project.version = project.version + 1
    db.flush()
    return project
