"""Background worker: outbox dispatch, job leases and housekeeping.

PostgreSQL is the only queue (ADR-014/015). Each tick reconciles expired job
leases, publishes a batch of outbox events, purges expired idempotency keys and
runs due jobs with a lease/epoch fence. SIGTERM stops the loop after the current
job finishes; an ungraceful death is covered by lease reconciliation.
"""

from __future__ import annotations

import logging
import os
import signal
import socket
import threading
import time
from app.services.diagnostics import observe, prune
import uuid
from datetime import datetime
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings, get_settings
from app.core.errors import DomainError
from app.core.logging import configure_logging
from app.db import build_engine, build_sessionmaker
from app.models.pipeline import Job, OutboxEvent
from app.services import (
    colleague_runtime,
    idempotency,
    jobs,
    management_chat,
    outbox,
    publications,
)
from app.services.auth import utcnow

logger = logging.getLogger("apptrek.worker")

# Register production handlers here. Unknown kinds fail terminally instead of
# retrying forever.
JOB_HANDLERS: dict[str, object] = {
    "colleague_turn": colleague_runtime.handle_job,
    publications.JOB_KIND: publications.handle_reconcile_job,
}


def _write_heartbeat(path: str) -> None:
    directory = Path(path).parent
    if str(directory):
        directory.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(str(threading.get_ident()), encoding="utf-8")


def _log_event(event: OutboxEvent) -> None:
    logger.info(
        "outbox_event_published",
        extra={
            "event": "outbox_event_published",
            "outbox_id": event.id,
            "event_type": event.event_type,
            "aggregate_type": event.aggregate_type,
            "aggregate_id": event.aggregate_id,
        },
    )


def _process_job(
    session_factory: sessionmaker[Session],
    db: Session,
    job: Job,
    *,
    worker_id: str,
    settings: Settings,
) -> None:
    """Run one handler inside a single transaction and finalize the job.

    The handler gets a :class:`jobs.HandlerSession`, so it can flush its effects
    but cannot commit them. On success the worker commits those effects and the
    ``succeeded`` status together. On any exception the whole transaction is
    rolled back and the failure is recorded in a *new* session, so a crashing
    handler can never leave partial writes behind.
    """

    handler = JOB_HANDLERS.get(job.kind)
    job_id = job.id
    lease_epoch = job.lease_epoch
    kind = job.kind
    if handler is None:
        db.rollback()
        _fail_in_new_session(
            session_factory,
            job_id=job_id,
            lease_epoch=lease_epoch,
            kind=kind,
            worker_id=worker_id,
            error=f"no handler registered for job kind '{kind}'",
            retryable=False,
        )
        return
    guarded = jobs.HandlerSession(db)
    try:
        handler(guarded, job, settings=settings)  # type: ignore[operator]
    except Exception as exc:  # noqa: BLE001 - handed to the lease protocol
        observe(db, job_id, "system", "worker_job", "error", code="job_handler_failed")
        logger.error(
            "job_handler_failed",
            extra={
                "event": "job_handler_failed",
                "job_id": str(job_id),
                "kind": kind,
                "error_type": type(exc).__name__,
            },
        )
        db.rollback()
        _fail_in_new_session(
            session_factory,
            job_id=job_id,
            lease_epoch=lease_epoch,
            kind=kind,
            worker_id=worker_id,
            error=f"{type(exc).__name__}: {exc}",
        )
    else:
        _finalize(
            jobs.succeed_job,
            db,
            job_id=job_id,
            lease_epoch=lease_epoch,
            kind=kind,
            worker_id=worker_id,
        )


def _fail_in_new_session(
    session_factory: sessionmaker[Session],
    *,
    job_id: uuid.UUID,
    lease_epoch: int,
    kind: str,
    worker_id: str,
    error: str,
    retryable: bool = True,
) -> None:
    with session_factory() as failure_db:
        _finalize(
            jobs.fail_job,
            failure_db,
            job_id=job_id,
            lease_epoch=lease_epoch,
            kind=kind,
            worker_id=worker_id,
            error=error,
            retryable=retryable,
        )


def _finalize(
    fn,
    db: Session,
    *,
    job_id: uuid.UUID,
    lease_epoch: int,
    kind: str,
    **kwargs,
) -> None:
    try:
        fn(
            db,
            job_id=job_id,
            lease_epoch=lease_epoch,
            **kwargs,
        )
    except DomainError as exc:
        # The lease was lost (for example, the handler outlived its TTL).
        # Never let that crash the worker loop; reconciliation will retry.
        # Rolling back here guarantees the handler's effects are discarded too.
        db.rollback()
        logger.warning(
            "job_finalize_rejected",
            extra={
                "event": "job_finalize_rejected",
                "job_id": str(job_id),
                "kind": kind,
                "reason_code": exc.reason_code,
            },
        )


def run_once(
    session_factory: sessionmaker[Session],
    *,
    settings: Settings,
    worker_id: str,
    now: datetime | None = None,
) -> dict[str, int]:
    """Perform one worker tick and return counters for observability/tests."""
    moment = now or utcnow()
    counters = {
        "expired_leases": 0,
        "published_events": 0,
        "purged_idempotency_keys": 0,
        "processed_jobs": 0,
        "publication_reconcile_jobs": 0,
    }
    with session_factory() as db:
        from app.services.management_plan import expire_advisor_waits

        expire_advisor_waits(db, settings, moment)
        counters["expired_leases"] = jobs.reconcile_expired_leases(
            db, now=moment
        )
        counters["publication_reconcile_jobs"] = (
            publications.enqueue_reconcile_if_due(
                db, settings=settings, now=moment
            )
        )
        counters["published_events"] = outbox.dispatch_pending(
            db,
            subscribers=(_log_event,),
            now=moment,
            batch_size=settings.outbox_batch_size,
        )
        counters["purged_idempotency_keys"] = idempotency.purge_expired(
            db, now=moment
        )

    for _ in range(settings.worker_job_batch_size):
        with session_factory() as db:
            claim_now = now or utcnow()
            job = jobs.claim_job(
                db,
                worker_id=worker_id,
                lease_ttl_seconds=settings.job_lease_ttl_seconds,
                now=claim_now,
            )
            if job is None:
                break
            if job.kind == management_chat.JOB_KIND:
                job_id, epoch = job.id, job.lease_epoch
                try:
                    management_chat.handle_job(db, job, settings=settings)
                except Exception:
                    db.rollback()
                    logger.warning("management_turn_interrupted", extra={"job_id": str(job_id)})
                    _fail_in_new_session(session_factory, job_id=job_id, lease_epoch=epoch,
                                         kind=management_chat.JOB_KIND, worker_id=worker_id,
                                         error="management turn interrupted")
                counters["processed_jobs"] += 1
                continue
            _process_job(
                session_factory,
                db,
                job,
                worker_id=worker_id,
                settings=settings,
            )
            counters["processed_jobs"] += 1
    return counters


def _resolve_worker_id(settings: Settings) -> str:
    if settings.worker_id:
        return settings.worker_id
    host = socket.gethostname() or "host"
    return f"worker-{host}-{os.getpid()}-{uuid.uuid4().hex[:8]}"


def run(settings: Settings | None = None) -> None:
    settings = settings or get_settings()
    configure_logging(settings.log_level)
    worker_id = _resolve_worker_id(settings)

    engine = build_engine(settings.database_url)
    session_factory = build_sessionmaker(engine)
    stop = threading.Event()

    def _handle_signal(signum: int, _frame: object) -> None:
        logger.info(
            "worker_stopping",
            extra={"event": "worker_stopping", "signal": signum},
        )
        stop.set()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    logger.info(
        "worker_started",
        extra={
            "event": "worker_started",
            "worker_id": worker_id,
            "poll_interval_seconds": settings.worker_poll_interval_seconds,
            "lease_ttl_seconds": settings.job_lease_ttl_seconds,
        },
    )
    try:
        next_cleanup = 0.0
        with session_factory() as db:
            observe(db, uuid.uuid4(), "system", "worker_started", "ok")
        while not stop.is_set():
            if time.monotonic() >= next_cleanup:
                next_cleanup = time.monotonic() + 300
                try:
                    with session_factory.begin() as maintenance:
                        prune(maintenance, settings.diagnostic_retention_days)
                except SQLAlchemyError:
                    logger.warning("diagnostics_cleanup_failed")
            try:
                counters = run_once(
                    session_factory, settings=settings, worker_id=worker_id
                )
                logger.debug(
                    "worker_tick",
                    extra={"event": "worker_tick", **counters},
                )
            except SQLAlchemyError as exc:
                logger.warning(
                    "worker_db_error",
                    extra={
                        "event": "worker_db_error",
                        "error_type": type(exc).__name__,
                    },
                )
            try:
                _write_heartbeat(settings.worker_heartbeat_path)
            except OSError as exc:
                logger.warning(
                    "worker_heartbeat_failed",
                    extra={
                        "event": "worker_heartbeat_failed",
                        "error_type": type(exc).__name__,
                    },
                )
            stop.wait(settings.worker_poll_interval_seconds)
    finally:
        engine.dispose()
        logger.info("worker_stopped", extra={"event": "worker_stopped"})


def main() -> None:
    run()


if __name__ == "__main__":
    main()
