"""Durable jobs with atomic claim, leases and epoch fencing.

A claim marks a pending job ``running`` and bumps ``lease_epoch``. Completion or
failure must present the same owner and epoch *and* an unexpired lease;
otherwise the call is rejected with ``409 stale_lease`` and the job is
untouched, so a slow worker that lost its lease cannot overwrite a newer
attempt. Expired leases are reconciled back to ``pending`` or, once
``max_attempts`` is exhausted, to ``failed`` with an audit record
(ADR-015 §03.8).

Handlers receive a :class:`HandlerSession`, a thin facade that exposes the
transaction for reading and flushing but refuses ``commit()``. The worker, not
the handler, commits the handler's effects together with the final job status so
an exception can never leave half-written state behind. A long handler may call
:func:`renew_lease` to extend its fence; the renewal is written in the handler's
own transaction and keeps the row locked until the handler finishes or crashes.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.pipeline import Job
from app.services.audit import record_audit
from app.services.auth import utcnow


class HandlerCommitError(DomainError):
    """Raised when a job handler tries to manage the transaction itself."""

    def __init__(self) -> None:
        super().__init__(
            status_code=500,
            reason_code="handler_commit_forbidden",
            message=(
                "job handlers must not commit; the worker commits the effects "
                "and the job status in a single transaction"
            ),
        )


class HandlerSession:
    """Facade over a :class:`Session` for job handlers.

    Everything except ``commit()`` is delegated to the underlying session, so
    handlers can query, add and ``flush()``. Committing is the worker's job and
    raises :class:`HandlerCommitError` instead of silently persisting a partial
    result. ``rollback()`` stays available so a handler can discard its own
    partial work before recording an internal failure.
    """

    def __init__(self, session: Session) -> None:
        object.__setattr__(self, "_session", session)

    @property
    def session(self) -> Session:
        return object.__getattribute__(self, "_session")

    def commit(self) -> None:
        raise HandlerCommitError()

    def __getattr__(self, name: str):  # noqa: ANN001 - transparent delegation
        return getattr(object.__getattribute__(self, "_session"), name)


def _stale_lease(job_id: uuid.UUID) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="stale_lease",
        message="the job lease is no longer held by this worker",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "stale_lease",
                "message": f"job {job_id} lease owner/epoch does not match",
            }
        ],
    )


def _not_found(job_id: uuid.UUID) -> DomainError:
    return DomainError(
        status_code=404,
        reason_code="not_found",
        message=f"job {job_id} not found",
    )


def backoff_delay(attempts: int) -> timedelta:
    return timedelta(seconds=min(2 ** max(attempts, 1), 3600))


def enqueue_job(
    db: Session,
    *,
    kind: str,
    payload: dict | None = None,
    run_at: datetime | None = None,
    max_attempts: int = 5,
    now: datetime | None = None,
) -> Job:
    """Add a job to the caller's transaction without committing it."""
    moment = now or utcnow()
    job = Job(
        id=uuid.uuid4(),
        kind=kind,
        payload=payload or {},
        status="pending",
        run_at=run_at or moment,
        attempts=0,
        max_attempts=max_attempts,
        lease_epoch=0,
        created_at=moment,
        updated_at=moment,
    )
    db.add(job)
    db.flush()
    return job


def claim_job(
    db: Session,
    *,
    worker_id: str,
    lease_ttl_seconds: int,
    now: datetime | None = None,
) -> Job | None:
    """Atomically claim the next due pending job and persist the lease."""
    moment = now or utcnow()
    job = db.execute(
        select(Job)
        .where(Job.status == "pending", Job.run_at <= moment)
        .order_by(Job.run_at, Job.created_at, Job.id)
        .limit(1)
        .with_for_update(skip_locked=True)
    ).scalar_one_or_none()
    if job is None:
        db.commit()
        return None
    job.status = "running"
    job.lease_owner = worker_id
    job.lease_expires_at = moment + timedelta(seconds=lease_ttl_seconds)
    job.lease_epoch += 1
    job.updated_at = moment
    db.commit()
    db.refresh(job)
    return job


def _validate_lease(
    db: Session,
    *,
    job_id: uuid.UUID,
    worker_id: str,
    lease_epoch: int,
    now: datetime,
) -> Job:
    job = db.execute(
        select(Job)
        .where(Job.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if job is None:
        raise _not_found(job_id)
    if (
        job.status != "running"
        or job.lease_owner != worker_id
        or job.lease_epoch != lease_epoch
        or job.lease_expires_at is None
        or job.lease_expires_at <= now
    ):
        raise _stale_lease(job_id)
    return job


def renew_lease(
    db: Session,
    *,
    job_id: uuid.UUID,
    worker_id: str,
    lease_epoch: int,
    extend_seconds: int,
    now: datetime | None = None,
) -> Job:
    """Extend a live lease for a long-running handler.

    The renewal is *flushed*, not committed: it happens inside the handler's
    transaction and the row lock acquired here keeps reconciliation from
    reclaiming the job while the handler runs. If the process dies the whole
    transaction (including the renewal) rolls back and the original, now
    expired, lease is reconciled as usual. An already-expired lease cannot be
    renewed and raises ``409 stale_lease``.
    """

    moment = now or utcnow()
    job = _validate_lease(
        db, job_id=job_id, worker_id=worker_id, lease_epoch=lease_epoch, now=moment
    )
    job.lease_expires_at = moment + timedelta(seconds=extend_seconds)
    job.updated_at = moment
    db.flush()
    return job


def succeed_job(
    db: Session,
    *,
    job_id: uuid.UUID,
    worker_id: str,
    lease_epoch: int,
    now: datetime | None = None,
) -> Job:
    moment = now or utcnow()
    job = _validate_lease(
        db,
        job_id=job_id,
        worker_id=worker_id,
        lease_epoch=lease_epoch,
        now=moment,
    )
    job.status = "succeeded"
    job.lease_expires_at = None
    job.last_error = None
    job.updated_at = moment
    db.commit()
    db.refresh(job)
    return job


def _record_terminal_failure(
    db: Session, job: Job, *, reason: str, detail: str
) -> None:
    record_audit(
        db,
        action="job.failed",
        result="error",
        target_type="job",
        target_id=str(job.id),
        reason=reason,
        details={
            "kind": job.kind,
            "attempts": job.attempts,
            "max_attempts": job.max_attempts,
            "last_error": detail[:500],
        },
    )


def fail_job(
    db: Session,
    *,
    job_id: uuid.UUID,
    worker_id: str,
    lease_epoch: int,
    error: str,
    retryable: bool = True,
    now: datetime | None = None,
) -> Job:
    """Record a failed attempt; retry with backoff until attempts are spent."""
    moment = now or utcnow()
    job = _validate_lease(
        db,
        job_id=job_id,
        worker_id=worker_id,
        lease_epoch=lease_epoch,
        now=moment,
    )
    job.attempts += 1
    job.last_error = error[:2000]
    job.lease_expires_at = None
    job.updated_at = moment
    if retryable and job.attempts < job.max_attempts:
        job.status = "pending"
        job.run_at = moment + backoff_delay(job.attempts)
    else:
        job.status = "failed"
        _record_terminal_failure(
            db,
            job,
            reason="max_attempts_exhausted" if retryable else "not_retryable",
            detail=error,
        )
    db.commit()
    db.refresh(job)
    return job


def reconcile_expired_leases(
    db: Session,
    *,
    now: datetime | None = None,
) -> int:
    """Return expired running jobs to pending, failing them when out of tries."""
    moment = now or utcnow()
    jobs = list(
        db.execute(
            select(Job)
            .where(Job.status == "running", Job.lease_expires_at <= moment)
            .with_for_update(skip_locked=True)
        ).scalars()
    )
    for job in jobs:
        job.attempts += 1
        job.last_error = "lease expired"
        job.lease_expires_at = None
        job.updated_at = moment
        if job.attempts >= job.max_attempts:
            job.status = "failed"
            _record_terminal_failure(
                db,
                job,
                reason="lease_expired",
                detail="lease expired before completion",
            )
        else:
            job.status = "pending"
            job.run_at = moment + backoff_delay(job.attempts)
    db.commit()
    return len(jobs)
