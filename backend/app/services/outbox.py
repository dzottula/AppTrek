"""Transactional outbox: record events with the change, publish afterwards.

Callers append an event inside the same database transaction as the domain
mutation, so a rollback removes both. The worker later claims unpublished rows
with ``FOR UPDATE SKIP LOCKED`` and marks them published; a failure increments
``attempts`` and leaves the row for a retry without duplicating a successful
publish (ADR-015 §03.8).

Contract for consumers:

* **At-least-once.** A subscriber that succeeds is marked published; a crash
  between running subscribers and the commit can deliver the same event twice.
  Consumers must be idempotent and deduplicate on ``event.id``.
* **``published_at`` is formation, not delivery.** It is the moment the worker
  finished dispatching the batch, not proof that every interested consumer saw
  it. SSE uses it only as the "is this event ready to stream" marker.
* **No network under the lock.** Subscribers must be in-process and fast; the
  ``FOR UPDATE`` lock is held until the batch commits, so a slow subscriber
  blocks new claims on the same rows. Network delivery belongs to an outbound
  component, not to ``dispatch_pending``.
* **Ids are not commit order.** ``BIGSERIAL`` values are assigned before commit,
  so a lower id can become visible after a higher one. SSE compensates with a
  grace window (see ``api/v1/events.py``); a subscriber processing a single
  batch sees rows in id order within that batch only.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable, Iterable
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.pipeline import OutboxEvent
from app.services.auth import utcnow

Subscriber = Callable[[OutboxEvent], None]


def record_event(
    db: Session,
    *,
    aggregate_type: str,
    aggregate_id: str | uuid.UUID,
    event_type: str,
    project_id: uuid.UUID | None = None,
    payload: dict | None = None,
    now: datetime | None = None,
) -> OutboxEvent:
    event = OutboxEvent(
        aggregate_type=aggregate_type,
        aggregate_id=str(aggregate_id),
        event_type=event_type,
        project_id=project_id,
        payload=payload or {},
        created_at=now or utcnow(),
    )
    db.add(event)
    db.flush()
    return event


def dispatch_pending(
    db: Session,
    *,
    subscribers: Iterable[Subscriber],
    now: datetime | None = None,
    batch_size: int = 50,
) -> int:
    """Publish one batch of unpublished events, returning how many succeeded.

    The row lock is held while subscribers run, so two workers cannot publish the
    same batch. A subscriber failure is recorded on the row and the event stays
    unpublished for a later attempt.
    """
    moment = now or utcnow()
    subscribers = tuple(subscribers)
    events = list(
        db.execute(
            select(OutboxEvent)
            .where(OutboxEvent.published_at.is_(None))
            .order_by(OutboxEvent.id)
            .limit(batch_size)
            .with_for_update(skip_locked=True)
        ).scalars()
    )
    published = 0
    for event in events:
        try:
            for subscriber in subscribers:
                subscriber(event)
        except Exception as exc:  # noqa: BLE001 - recorded, never swallowed
            event.attempts += 1
            event.last_error = str(exc)[:2000]
        else:
            event.published_at = moment
            event.last_error = None
            published += 1
    db.commit()
    return published
