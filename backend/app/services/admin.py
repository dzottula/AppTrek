"""Instance administrator stop switches.

Stopping records the scope, target and reason in PostgreSQL. It never deletes
data or cancels accepted decisions; ``resume`` simply clears the flag. Every
change writes an ``audit_event`` (``admin.stop`` / ``admin.resume``) whose
details contain only identifiers and the scope, never message bodies.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.instance_settings import InstanceSettings
from app.models.participant import Participant
from app.models.project import Project
from app.services.audit import record_audit
from app.services.outbox import record_event

VALID_SCOPES = frozenset({"installation", "project", "participant"})


def _not_found(kind: str) -> DomainError:
    return DomainError(
        status_code=404, reason_code="not_found", message=f"{kind} not found"
    )


def _invalid_scope() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_scope",
        message="scope must be installation, project or participant",
    )


def get_instance_settings(db: Session) -> InstanceSettings:
    settings = db.get(InstanceSettings, 1)
    if settings is None:
        settings = InstanceSettings(
            id=1,
            stopped_all=False,
            stopped_reason=None,
            updated_by=None,
        )
        db.add(settings)
        db.flush()
    return settings


def _lock_instance_settings(db: Session) -> InstanceSettings:
    get_instance_settings(db)
    return db.execute(
        select(InstanceSettings)
        .where(InstanceSettings.id == 1)
        .with_for_update()
    ).scalar_one()


def _resolve_target(
    db: Session, *, scope: str, target_id: uuid.UUID | None
):
    if scope == "installation":
        return None
    if scope == "project":
        if target_id is None:
            raise _invalid_scope()
        project = db.execute(
            select(Project).where(Project.id == target_id).with_for_update()
        ).scalar_one_or_none()
        if project is None:
            raise _not_found("project")
        return project
    if scope == "participant":
        if target_id is None:
            raise _invalid_scope()
        participant = db.execute(
            select(Participant)
            .where(Participant.id == target_id)
            .with_for_update()
        ).scalar_one_or_none()
        if participant is None:
            raise _not_found("participant")
        return participant
    raise _invalid_scope()


def stop(
    db: Session,
    *,
    actor: Participant,
    scope: str,
    target_id: uuid.UUID | None,
    reason: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> dict:
    if scope not in VALID_SCOPES:
        raise _invalid_scope()
    target = _resolve_target(db, scope=scope, target_id=target_id)

    if scope == "installation":
        settings = _lock_instance_settings(db)
        settings.stopped_all = True
        settings.stopped_reason = reason
        settings.updated_by = actor.id
        settings.updated_at = now
        resolved_target = "installation"
    elif scope == "project":
        target.stopped = True
        target.stopped_reason = reason
        target.updated_at = now
        resolved_target = target.id
    else:
        target.stopped = True
        target.stopped_reason = reason
        resolved_target = target.id
    db.flush()

    record_audit(
        db,
        action="admin.stop",
        result="allow",
        actor_participant_id=actor.id,
        target_type=scope,
        target_id=str(resolved_target),
        project_id=target.id if scope == "project" else None,
        reason=reason,
        request_id=request_id,
        ip=ip,
        details={"scope": scope},
    )
    record_event(
        db,
        aggregate_type="instance" if scope == "installation" else scope,
        aggregate_id=resolved_target,
        event_type="admin.stopped",
        project_id=target.id if scope == "project" else None,
        payload={
            "scope": scope,
            "target_id": str(resolved_target),
            "reason": reason,
        },
        now=now,
    )
    db.flush()
    return stop_state(db)


def resume(
    db: Session,
    *,
    actor: Participant,
    scope: str,
    target_id: uuid.UUID | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> dict:
    if scope not in VALID_SCOPES:
        raise _invalid_scope()
    target = _resolve_target(db, scope=scope, target_id=target_id)

    if scope == "installation":
        settings = _lock_instance_settings(db)
        settings.stopped_all = False
        settings.stopped_reason = None
        settings.updated_by = actor.id
        settings.updated_at = now
        resolved_target = "installation"
    elif scope == "project":
        target.stopped = False
        target.stopped_reason = None
        target.updated_at = now
        resolved_target = target.id
    else:
        target.stopped = False
        target.stopped_reason = None
        resolved_target = target.id
    db.flush()

    record_audit(
        db,
        action="admin.resume",
        result="allow",
        actor_participant_id=actor.id,
        target_type=scope,
        target_id=str(resolved_target),
        project_id=target.id if scope == "project" else None,
        request_id=request_id,
        ip=ip,
        details={"scope": scope},
    )
    record_event(
        db,
        aggregate_type="instance" if scope == "installation" else scope,
        aggregate_id=resolved_target,
        event_type="admin.resumed",
        project_id=target.id if scope == "project" else None,
        payload={
            "scope": scope,
            "target_id": str(resolved_target),
        },
        now=now,
    )
    db.flush()
    return stop_state(db)


def stop_state(db: Session) -> dict:
    settings = db.get(InstanceSettings, 1)
    installation = {
        "stopped": bool(settings.stopped_all) if settings is not None else False,
        "reason": settings.stopped_reason if settings is not None else None,
    }
    projects = list(
        db.execute(
            select(Project)
            .where(Project.stopped.is_(True))
            .order_by(Project.slug)
        ).scalars()
    )
    participants = list(
        db.execute(
            select(Participant)
            .where(Participant.stopped.is_(True))
            .order_by(Participant.handle)
        ).scalars()
    )
    return {
        "installation": installation,
        "projects": [
            {
                "id": str(p.id),
                "slug": p.slug,
                "reason": p.stopped_reason,
            }
            for p in projects
        ],
        "participants": [
            {
                "id": str(p.id),
                "handle": p.handle,
                "reason": p.stopped_reason,
            }
            for p in participants
        ],
    }
