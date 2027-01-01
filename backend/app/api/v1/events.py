"""Server-Sent Events from the durable outbox.

The stream is a poll of ``outbox_event`` rather than an in-process pub/sub, so
events survive a worker or API restart and there is no Redis/Kafka dependency.
Only events for projects where the participant has active membership (or events
without a project) are delivered; an instance administrator without membership
does not receive project events.

The stream is a delivery window, not a guarantee: REST is the source of truth.
A reconnect whose cursor lags the outbox by more than ``sse_resync_max_lag``
(or is ahead of the server after a reset) is refused with ``409
resync_required``; the client must re-read state over REST and start a new
stream. A live stream that observes an arbitrary gap cannot resume silently.

``BIGSERIAL`` assigns an id before the producing transaction commits, so a row
with a lower id can become visible *after* a higher id. The stream therefore
re-reads the last ``sse_grace_seconds`` and suppresses ids it already sent in
that window. ``Last-Event-ID`` stays an id cursor; the emitted ``id:`` field is
kept monotonic so a reconnect cannot step the cursor backwards. Delivery is
at-least-once: a consumer deduplicates on the payload ``id``.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session, sessionmaker
from starlette.concurrency import run_in_threadpool

from app.api.deps import (
    Principal,
    enforce_scope,
    get_db,
    get_principal,
    get_settings,
)
from app.config import Settings
from app.core.errors import DomainError
from app.models.auth import ApiToken, AuthSession
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.pipeline import OutboxEvent
from app.services.auth import utcnow
from app.services.management_chat import PRIVATE_EVENT, visible_project_ids
from app.services.secretary_chat import EVENT as SECRETARY_EVENT
from app.services.secretary_chat import owner_project_ids

router = APIRouter()


def _format(event: OutboxEvent, *, cursor: int | None = None) -> str:
    data = {
        "id": event.id,
        "type": event.event_type,
        "aggregate_type": event.aggregate_type,
        "aggregate_id": event.aggregate_id,
        "project_id": str(event.project_id) if event.project_id else None,
        "payload": event.payload or {},
        "created_at": event.created_at.isoformat() if event.created_at else None,
    }
    stream_id = event.id if cursor is None else cursor
    return (
        f"id: {stream_id}\n"
        f"event: {event.event_type}\n"
        f"data: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"
    )


def _member_project_ids(db: Session, participant_id: uuid.UUID) -> set[uuid.UUID]:
    rows = db.execute(
        select(Membership.scope_id).where(
            Membership.participant_id == participant_id,
            Membership.scope_kind == "project",
            Membership.scope_id.is_not(None),
            Membership.archived_at.is_(None),
        )
    ).scalars()
    return {row for row in rows if row is not None}


def _has_instance_membership(db: Session, participant_id: uuid.UUID) -> bool:
    return (
        db.execute(
            select(Membership.id).where(
                Membership.participant_id == participant_id,
                Membership.scope_kind == "instance",
                Membership.archived_at.is_(None),
            ).limit(1)
        ).first()
        is not None
    )


def _scope_filters(
    project_ids: set[uuid.UUID], include_instance: bool,
    management_ids: set[uuid.UUID] | None = None,
    secretary_ids: set[uuid.UUID] | None = None,
) -> list:
    filters = []
    private_types = (PRIVATE_EVENT, SECRETARY_EVENT)
    if include_instance:
        filters.append(and_(OutboxEvent.project_id.is_(None), OutboxEvent.event_type.not_in(private_types)))
    if project_ids:
        filters.append(and_(OutboxEvent.project_id.in_(project_ids), OutboxEvent.event_type.not_in(private_types)))
    if management_ids:
        filters.append(and_(OutboxEvent.project_id.in_(management_ids),
                            OutboxEvent.event_type.in_((PRIVATE_EVENT,))))
    if secretary_ids:
        filters.append(and_(OutboxEvent.project_id.in_(secretary_ids),
                            OutboxEvent.event_type == SECRETARY_EVENT))
    return filters


def _seed_seen(
    session_factory: sessionmaker,
    *,
    project_ids: set[uuid.UUID],
    include_instance: bool,
    upto_id: int,
    grace_seconds: float,
    management_ids: set[uuid.UUID] | None = None,
    secretary_ids: set[uuid.UUID] | None = None,
) -> dict[int, datetime]:
    """Ids at or below the resume cursor that are already recent enough to be
    re-read by the grace window, so a reconnect does not deliver them again."""

    if grace_seconds <= 0 or upto_id <= 0:
        return {}
    filters = _scope_filters(project_ids, include_instance, management_ids, secretary_ids)
    if not filters:
        return {}
    cutoff = utcnow() - timedelta(seconds=grace_seconds)
    with session_factory() as session:
        rows = session.execute(
            select(OutboxEvent.id, OutboxEvent.created_at).where(
                OutboxEvent.id <= upto_id,
                OutboxEvent.created_at >= cutoff,
                or_(*filters),
            )
        ).all()
    return {row[0]: row[1] for row in rows}


def _fetch_frames(
    session_factory: sessionmaker,
    *,
    project_ids: set[uuid.UUID],
    include_instance: bool,
    last_id: int,
    grace_seconds: float = 0.0,
    seen: dict[int, datetime] | None = None,
    management_ids: set[uuid.UUID] | None = None,
    secretary_ids: set[uuid.UUID] | None = None,
) -> tuple[list[str], int]:
    filters = _scope_filters(project_ids, include_instance, management_ids, secretary_ids)
    if not filters:
        return [], last_id
    delivered = seen if seen is not None else {}
    cutoff = (
        utcnow() - timedelta(seconds=grace_seconds)
        if grace_seconds > 0
        else None
    )
    with session_factory() as session:
        # Forward page is independent of the grace window so a burst of recent
        # already-sent events can never crowd out a new higher id.
        events = list(
            session.execute(
                select(OutboxEvent)
                .where(OutboxEvent.id > last_id, or_(*filters))
                .order_by(OutboxEvent.id)
                .limit(200)
            ).scalars()
        )
        if cutoff is not None:
            late = list(
                session.execute(
                    select(OutboxEvent)
                    .where(
                        OutboxEvent.id <= last_id,
                        OutboxEvent.created_at >= cutoff,
                        or_(*filters),
                    )
                    .order_by(OutboxEvent.id)
                ).scalars()
            )
            events = sorted([*late, *events], key=lambda event: event.id)
    if not events:
        return [], last_id
    frames: list[str] = []
    high_water = last_id
    for event in events:
        if event.id in delivered:
            continue
        delivered[event.id] = event.created_at
        frames.append(_format(event, cursor=max(high_water, event.id)))
        if event.id > high_water:
            high_water = event.id
    if cutoff is not None:
        stale = [
            event_id
            for event_id, created_at in delivered.items()
            if created_at is not None and created_at < cutoff
        ]
        for event_id in stale:
            delivered.pop(event_id, None)
    return frames, high_water


@dataclass
class StreamView:
    project_ids: set[uuid.UUID]
    include_instance: bool
    management_ids: set[uuid.UUID] = field(default_factory=set)
    secretary_ids: set[uuid.UUID] = field(default_factory=set)


def _revalidate(
    session_factory: sessionmaker,
    *,
    participant_id: uuid.UUID,
    auth_kind: str,
    credential_id: uuid.UUID,
) -> StreamView | None:
    """Re-check the credential and memberships for one poll iteration.

    A long-lived stream must not outlive a revoked session/token or a lost
    membership; returning ``None`` tells the generator to emit
    ``stream_revoked`` and close.
    """

    now = utcnow()
    with session_factory() as session:
        participant = session.get(Participant, participant_id)
        if participant is None or participant.archived_at is not None:
            return None
        if auth_kind == "session":
            credential = session.get(AuthSession, credential_id)
            if (
                credential is None
                or credential.participant_id != participant_id
                or credential.revoked_at is not None
                or credential.expires_at <= now
            ):
                return None
        elif auth_kind == "bearer":
            credential = session.get(ApiToken, credential_id)
            if (
                credential is None
                or credential.participant_id != participant_id
                or credential.revoked_at is not None
                or (
                    credential.expires_at is not None
                    and credential.expires_at <= now
                )
            ):
                return None
        else:
            return None
        return StreamView(
            project_ids=_member_project_ids(session, participant_id),
            include_instance=_has_instance_membership(session, participant_id),
            # API keys are bound to no session: private channels (management,
            # strategy and the owner-only secretary channel) stay invisible.
            management_ids=set(session.scalars(visible_project_ids(participant_id))) if auth_kind == "session" else set(),
            secretary_ids=set(session.scalars(owner_project_ids(participant_id))) if auth_kind == "session" else set(),
        )


async def _stream(
    session_factory: sessionmaker,
    *,
    participant_id: uuid.UUID,
    auth_kind: str,
    credential_id: uuid.UUID,
    start_after: int,
    poll_interval: float,
    heartbeat: float,
    grace_seconds: float = 0.0,
) -> AsyncIterator[str]:
    last_id = start_after
    last_beat = time.monotonic()
    had_access = False
    seen: dict[int, datetime] = {}
    seeded = False
    while True:
        view = await run_in_threadpool(
            _revalidate,
            session_factory,
            participant_id=participant_id,
            auth_kind=auth_kind,
            credential_id=credential_id,
        )
        if view is None:
            yield 'event: stream_revoked\ndata: {"reason":"access_revoked"}\n\n'
            return
        has_access = bool(view.project_ids or view.include_instance)
        if had_access and not has_access:
            yield 'event: stream_revoked\ndata: {"reason":"access_revoked"}\n\n'
            return
        had_access = has_access
        if not seeded:
            # On resume, ids at or below the cursor are usually invisible to the
            # grace query, but events inserted with a lower id and committed just
            # before the reconnect would be re-read and duplicated. Seed them.
            seen = await run_in_threadpool(
                _seed_seen,
                session_factory,
                project_ids=view.project_ids,
                include_instance=view.include_instance,
                upto_id=last_id,
                grace_seconds=grace_seconds,
                management_ids=view.management_ids,
                secretary_ids=view.secretary_ids,
            )
            seeded = True
        frames, last_id = await run_in_threadpool(
            _fetch_frames,
            session_factory,
            project_ids=view.project_ids,
            include_instance=view.include_instance,
            last_id=last_id,
            grace_seconds=grace_seconds,
            seen=seen,
            management_ids=view.management_ids,
            secretary_ids=view.secretary_ids,
        )
        for frame in frames:
            yield frame
        moment = time.monotonic()
        if moment - last_beat >= heartbeat:
            yield ": heartbeat\n\n"
            last_beat = moment
        await asyncio.sleep(poll_interval)


@router.get("/events/stream")
def stream_events(
    request: Request,
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
    last_event_id_query: str | None = Query(default=None, alias="last_event_id"),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> StreamingResponse:
    enforce_scope(principal, "events:read")
    raw_last = last_event_id if last_event_id is not None else last_event_id_query
    max_id = db.execute(select(func.max(OutboxEvent.id))).scalar() or 0
    if raw_last:
        try:
            start_after = int(raw_last)
        except ValueError as exc:
            raise HTTPException(
                status_code=400, detail="Last-Event-ID must be an integer"
            ) from exc
        if start_after < 0:
            raise HTTPException(
                status_code=400, detail="Last-Event-ID must not be negative"
            )
        if start_after > max_id:
            raise DomainError(
                status_code=409,
                reason_code="resync_required",
                message=(
                    "the cursor is ahead of the server; re-read state over REST"
                ),
            )
        if max_id - start_after > settings.sse_resync_max_lag:
            raise DomainError(
                status_code=409,
                reason_code="resync_required",
                message=(
                    "the cursor is outside the stream window; re-read state "
                    "over REST and connect without Last-Event-ID"
                ),
            )
    else:
        start_after = max_id

    if principal.auth_kind == "session" and principal.session is not None:
        credential_id = principal.session.id
    elif principal.token is not None:
        credential_id = principal.token.id
    else:
        raise HTTPException(status_code=401, detail="authentication required")
    session_factory = request.app.state.sessionmaker
    # Release the request-scoped connection before the long-lived stream; the
    # generator uses its own short-lived sessions per poll.
    db.close()

    return StreamingResponse(
        _stream(
            session_factory,
            participant_id=principal.participant_id,
            auth_kind=principal.auth_kind,
            credential_id=credential_id,
            start_after=start_after,
            poll_interval=settings.sse_poll_interval_seconds,
            heartbeat=settings.sse_heartbeat_seconds,
            grace_seconds=settings.sse_grace_seconds,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )
