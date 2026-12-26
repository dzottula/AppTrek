"""Colleague lifecycle: active / disabled / archived (DOG-01).

State mapping uses existing fields with a minimal schema change:
``colleague.status`` gains ``archived`` (migration 0034), and archiving keeps
the linked AI participant in sync (``participant.archived_at``), so the pair
can never contradict each other.

* ``disable`` is a reversible pause: no new assignments, no claim/renew/
  submit/preflight — the executor check blocks every harness operation. An
  active claim lease is dropped and the assignment version is bumped, so the
  old client cannot submit on the old lease even after re-enabling.
* ``archive`` is a team exit: the linked participant is archived through the
  regular service (sessions and tokens revoked, active assignments released,
  task history kept), tokens bound to the colleague's assignments are revoked,
  revisions and statistics stay untouched.
* ``restore`` brings the colleague back as ``active`` without reviving old
  assignments, leases, revoked tokens or memberships that were terminated.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import select, text, update
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.auth import ApiToken
from app.models.gateway import Colleague
from app.models.participant import Participant
from app.models.work import Assignment


def linked_participant(db: Session, colleague: Colleague) -> Participant | None:
    if colleague.participant_id is None:
        return None
    return db.get(Participant, colleague.participant_id)


def handle_taken(
    db: Session,
    handle: str,
    *,
    exclude_colleague_id: uuid.UUID | None = None,
    exclude_participant_id: uuid.UUID | None = None,
) -> bool:
    """True when ``handle`` is used by another colleague, participant or is a
    reserved historical mention."""

    colleague_id = db.scalar(
        select(Colleague.id).where(Colleague.handle == handle)
    )
    if colleague_id is not None and colleague_id != exclude_colleague_id:
        return True
    participant_id = db.scalar(
        select(Participant.id).where(Participant.handle == handle)
    )
    if participant_id is not None and participant_id != exclude_participant_id:
        return True
    reserved = db.scalar(
        text(
            "select colleague_id from reserved_mention where handle=:h"
        ),
        {"h": handle},
    )
    if reserved is not None and reserved != exclude_colleague_id:
        return True
    return False


def handle_suggestion(db: Session, handle: str, *, exclude_colleague_id=None,
                      exclude_participant_id=None) -> str:
    for index in range(2, 10002):
        candidate = f"{handle[: 32 - len(str(index)) - 1]}-{index}"
        if not handle_taken(
            db,
            candidate,
            exclude_colleague_id=exclude_colleague_id,
            exclude_participant_id=exclude_participant_id,
        ):
            return candidate
    return handle


def handle_conflict_error(db: Session, handle: str, *, exclude_colleague_id=None,
                          exclude_participant_id=None) -> DomainError:
    suggestion = handle_suggestion(
        db,
        handle,
        exclude_colleague_id=exclude_colleague_id,
        exclude_participant_id=exclude_participant_id,
    )
    return DomainError(
        status_code=409,
        reason_code="handle_taken",
        message=(
            f"handle '{handle}' is already taken; free suggestion: '{suggestion}'"
        ),
        reasons=[
            {
                "check": "uniqueness",
                "decision": "deny",
                "reason_code": "handle_taken",
                "message": f"handle '{handle}' is already taken",
            }
        ],
    )


def release_leases(db: Session, participant_id: uuid.UUID) -> int:
    """Drop active claim leases of this executor; assignments stay active."""

    assignments = list(
        db.execute(
            select(Assignment)
            .where(
                Assignment.participant_id == participant_id,
                Assignment.released_at.is_(None),
            )
            .with_for_update()
        ).scalars()
    )
    changed = 0
    for assignment in assignments:
        if (
            assignment.claimed_at is not None
            or assignment.lease_expires_at is not None
            or assignment.claim_token_id is not None
            or assignment.claim_spec_revision_id is not None
        ):
            assignment.claimed_at = None
            assignment.lease_expires_at = None
            assignment.claim_token_id = None
            assignment.claim_spec_revision_id = None
            assignment.version += 1
            changed += 1
    return changed


def revoke_assignment_tokens(
    db: Session, participant_id: uuid.UUID, *, now: datetime
) -> int:
    """Revoke project API tokens bound to this executor's assignments."""

    assignment_ids = select(Assignment.id).where(
        Assignment.participant_id == participant_id
    )
    result = db.execute(
        update(ApiToken)
        .where(
            ApiToken.assignment_id.in_(assignment_ids),
            ApiToken.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    return int(result.rowcount or 0)


def disable(db: Session, colleague: Colleague, *, now: datetime) -> bool:
    if colleague.status == "archived":
        raise DomainError(
            status_code=409,
            reason_code="colleague_archived",
            message="restore the colleague from archive first",
        )
    if colleague.status == "disabled":
        return False
    colleague.status = "disabled"
    if colleague.participant_id is not None:
        release_leases(db, colleague.participant_id)
    db.flush()
    return True


def enable(db: Session, colleague: Colleague, *, now: datetime) -> bool:
    if colleague.status == "archived":
        raise DomainError(
            status_code=409,
            reason_code="colleague_archived",
            message="restore the colleague from archive first",
        )
    if colleague.status == "active":
        return False
    colleague.status = "active"
    db.flush()
    return True


def archive(
    db: Session,
    colleague: Colleague,
    *,
    actor_id: uuid.UUID,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> bool:
    if colleague.status == "archived":
        return False
    colleague.status = "archived"
    participant = linked_participant(db, colleague)
    if participant is not None:
        if participant.archived_at is None:
            from app.services import participants as participants_service

            participants_service.archive_participant(
                db,
                participant=participant,
                actor_id=actor_id,
                now=now,
                request_id=request_id,
                ip=ip,
            )
        revoke_assignment_tokens(db, participant.id, now=now)
    db.flush()
    return True


def restore(db: Session, colleague: Colleague) -> bool:
    if colleague.status != "archived":
        return False
    colleague.status = "active"
    participant = linked_participant(db, colleague)
    if participant is not None:
        # Lock order Colleague -> Participant, then un-archive.
        db.execute(
            select(Participant)
            .where(Participant.id == participant.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalar_one()
        if participant.archived_at is not None:
            participant.archived_at = None
    db.flush()
    return True


def on_participant_archived(db: Session, participant_id: uuid.UUID) -> None:
    """Keep the colleague state consistent when its participant is archived."""

    colleague = db.execute(
        select(Colleague)
        .where(Colleague.participant_id == participant_id)
        .with_for_update()
    ).scalar_one_or_none()
    if colleague is not None and colleague.status != "archived":
        colleague.status = "archived"


def on_participant_restored(db: Session, participant_id: uuid.UUID) -> None:
    colleague = db.execute(
        select(Colleague)
        .where(Colleague.participant_id == participant_id)
        .with_for_update()
    ).scalar_one_or_none()
    if colleague is not None and colleague.status == "archived":
        colleague.status = "active"


def require_assignable(db: Session, participant_id: uuid.UUID) -> None:
    """Reject a new assignment to a disabled or archived colleague."""

    participant = db.get(Participant, participant_id)
    if participant is None or participant.kind != "ai":
        return
    colleague = db.execute(
        select(Colleague).where(Colleague.participant_id == participant.id)
    ).scalar_one_or_none()
    if colleague is None or colleague.status == "active":
        return
    raise DomainError(
        status_code=422,
        reason_code="invalid_assignee",
        message=(
            f"colleague is {colleague.status} and cannot receive an assignment"
        ),
    )
