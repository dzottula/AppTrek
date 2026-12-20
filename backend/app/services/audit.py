"""Append-only audit helper.

``details`` is reserved for non-sensitive context. Passwords, raw tokens and
TOTP secrets must never be placed here.
"""

import uuid

from sqlalchemy.orm import Session

from app.models.audit import AuditEvent


def record_audit(
    db: Session,
    *,
    action: str,
    result: str,
    actor_participant_id: uuid.UUID | None = None,
    target_type: str | None = None,
    target_id: str | None = None,
    project_id: uuid.UUID | None = None,
    reason: str | None = None,
    request_id: str | None = None,
    ip: str | None = None,
    details: dict | None = None,
) -> AuditEvent:
    event = AuditEvent(
        action=action,
        result=result,
        actor_participant_id=actor_participant_id,
        target_type=target_type,
        target_id=target_id,
        project_id=project_id,
        reason=reason,
        request_id=request_id,
        ip=ip,
        details=details or {},
    )
    db.add(event)
    db.flush()
    return event
