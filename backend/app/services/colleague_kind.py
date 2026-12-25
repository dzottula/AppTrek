"""Delegation-to-external-AI invariant (ADR-057).

Owner rule: every task handed to an AI outside AppTrek has a registered
external colleague as the responsible executor — there are no anonymous
external AI executors. A human executor with a personal harness token stays
allowed: a human is not an external AI. The check is reusable; callers choose
the HTTP status (token issuance rejects with 422, claim with 403).
"""

from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.gateway import Colleague
from app.models.participant import Participant


def require_external_executor(
    db: Session,
    participant_id: uuid.UUID,
    *,
    status_code: int = 403,
) -> None:
    """Allow delegation only to a registered active external colleague.

    For an AI participant this requires a linked ``Colleague`` (1:1 by
    ``Colleague.participant_id``) with ``kind == 'external'`` and an
    ``active`` status. A human participant always passes. A missing
    participant fails closed: identity cannot be proven, delegation is
    refused.
    """

    participant = db.get(Participant, participant_id)
    if participant is None:
        raise DomainError(
            status_code=status_code,
            reason_code="external_colleague_required",
            message=(
                "the assignment executor does not exist; "
                "an external AI executor must be a registered external colleague"
            ),
        )
    if participant.archived_at is not None:
        # Review #5: an archived identity never executes, even when the
        # colleague row was not (yet) synchronized with it.
        raise DomainError(
            status_code=status_code,
            reason_code="external_colleague_required",
            message="the assignment executor is archived",
        )
    if participant.kind != "ai":
        return
    colleague = db.execute(
        select(Colleague).where(Colleague.participant_id == participant.id)
    ).scalar_one_or_none()
    if (
        colleague is not None
        and colleague.kind == "external"
        and colleague.status == "active"
    ):
        return
    raise DomainError(
        status_code=status_code,
        reason_code="external_colleague_required",
        message=(
            "an AI executor working outside AppTrek must be a registered "
            "active external colleague"
        ),
    )
