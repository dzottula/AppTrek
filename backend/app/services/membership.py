"""Membership lookups and scope checks."""

import uuid
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.membership import Membership
from app.models.project import Project

PROJECT_ADMIN_ROLES = frozenset({"owner", "admin"})
PROJECT_ROLES = frozenset({"owner", "admin", "member", "viewer"})
INSTANCE_ROLES = frozenset({"admin", "member"})
PROJECT_ROLE_RANK = {"viewer": 1, "member": 2, "admin": 3, "owner": 4}


def project_role_rank(role: str) -> int:
    return PROJECT_ROLE_RANK.get(role, 0)


def active_membership(
    db: Session,
    *,
    participant_id: uuid.UUID,
    scope_kind: str,
    scope_id: uuid.UUID | None,
) -> Membership | None:
    stmt = select(Membership).where(
        Membership.participant_id == participant_id,
        Membership.scope_kind == scope_kind,
        Membership.archived_at.is_(None),
    )
    if scope_id is None:
        stmt = stmt.where(Membership.scope_id.is_(None))
    else:
        stmt = stmt.where(Membership.scope_id == scope_id)
    return db.execute(stmt).scalar_one_or_none()


def active_project_owner(
    db: Session, project_id: uuid.UUID
) -> Membership | None:
    return db.execute(
        select(Membership)
        .where(
            Membership.scope_kind == "project",
            Membership.scope_id == project_id,
            Membership.role == "owner",
            Membership.archived_at.is_(None),
        )
        .order_by(Membership.created_at)
    ).scalars().first()


def find_membership(
    db: Session,
    *,
    participant_id: uuid.UUID,
    scope_kind: str,
    scope_id: uuid.UUID | None,
) -> Membership | None:
    return _membership_query(
        db,
        participant_id=participant_id,
        scope_kind=scope_kind,
        scope_id=scope_id,
    )


def is_instance_admin(db: Session, participant_id: uuid.UUID) -> bool:
    membership = active_membership(
        db,
        participant_id=participant_id,
        scope_kind="instance",
        scope_id=None,
    )
    return membership is not None and membership.role == "admin"


def is_project_admin(
    db: Session,
    *,
    participant_id: uuid.UUID,
    project_id: uuid.UUID,
) -> bool:
    membership = active_membership(
        db,
        participant_id=participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    return membership is not None and membership.role in PROJECT_ADMIN_ROLES


def list_memberships(
    db: Session, participant_id: uuid.UUID
) -> list[Membership]:
    stmt = (
        select(Membership)
        .where(
            Membership.participant_id == participant_id,
            Membership.archived_at.is_(None),
        )
        .order_by(Membership.created_at)
    )
    return list(db.execute(stmt).scalars())


def project_exists(db: Session, project_id: uuid.UUID) -> bool:
    return db.get(Project, project_id) is not None


def _membership_query(
    db: Session,
    *,
    participant_id: uuid.UUID,
    scope_kind: str,
    scope_id: uuid.UUID | None,
):
    stmt = select(Membership).where(
        Membership.participant_id == participant_id,
        Membership.scope_kind == scope_kind,
    )
    if scope_id is None:
        stmt = stmt.where(Membership.scope_id.is_(None))
    else:
        stmt = stmt.where(Membership.scope_id == scope_id)
    return db.execute(stmt).scalar_one_or_none()


def upsert_membership(
    db: Session,
    *,
    participant_id: uuid.UUID,
    scope_kind: str,
    scope_id: uuid.UUID | None,
    role: str,
    now: datetime,
) -> Membership:
    """Create, reactivate or update a membership.

    The unique scope index covers archived rows too, so archiving never frees a
    slot; a returning member reuses the same row.
    """

    membership = _membership_query(
        db,
        participant_id=participant_id,
        scope_kind=scope_kind,
        scope_id=scope_id,
    )
    if membership is not None:
        if scope_kind == "project" and role == "viewer":
            from app.services.project_lead import protect
            protect(db, participant_id, scope_id)
        membership.role = role
        membership.archived_at = None
        db.flush()
        return membership
    membership = Membership(
        id=uuid.uuid4(),
        participant_id=participant_id,
        scope_kind=scope_kind,
        scope_id=scope_id,
        role=role,
        created_at=now,
    )
    db.add(membership)
    db.flush()
    return membership


def archive_membership(
    db: Session,
    *,
    participant_id: uuid.UUID,
    scope_kind: str,
    scope_id: uuid.UUID | None,
    now: datetime,
) -> Membership | None:
    membership = _membership_query(
        db,
        participant_id=participant_id,
        scope_kind=scope_kind,
        scope_id=scope_id,
    )
    if membership is None or membership.archived_at is not None:
        return None
    if scope_kind == "project":
        from app.services.project_lead import protect
        protect(db, participant_id, scope_id)
    membership.functions = []
    membership.archived_at = now
    db.flush()
    return membership
