"""Small API helper binding ``Idempotency-Key`` to the stored response."""

from __future__ import annotations

from dataclasses import dataclass

from fastapi import Request
from sqlalchemy.orm import Session

from app.api.deps import Principal
from app.models.pipeline import IdempotencyKey
from app.services import idempotency as service


@dataclass
class Guard:
    row: IdempotencyKey
    digest: str
    key: str


def _canonical_body(body: object) -> object:
    if hasattr(body, "model_dump"):
        return body.model_dump(mode="json")
    return body


def begin(
    db: Session,
    *,
    principal: Principal,
    request: Request,
    key: str | None,
    body: object,
    ttl_hours: int,
) -> tuple[Guard | None, dict | None]:
    cleaned = (key or "").strip()
    if not cleaned:
        return None, None
    digest = service.request_hash(
        method=request.method,
        path=request.url.path,
        body=_canonical_body(body),
        actor_id=principal.participant_id,
    )
    row, replay = service.begin(
        db, key=cleaned, digest=digest, ttl_hours=ttl_hours
    )
    return Guard(row=row, digest=digest, key=cleaned), replay


def store(
    db: Session,
    guard: Guard | None,
    *,
    status: int,
    body: dict,
) -> None:
    if guard is not None:
        service.store_response(db, guard.row, status=status, body=body)


def discard(db: Session, guard: Guard | None) -> None:
    if guard is None:
        return
    # Drop any uncommitted domain effects, then remove a key row that a deny
    # path may have committed while writing its audit event.
    db.rollback()
    service.discard(db, key=guard.key, digest=guard.digest)
