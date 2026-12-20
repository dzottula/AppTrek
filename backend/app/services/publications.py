"""Publication reconciliation (ТЗ-03 F).

A merge reported by an executor is not trusted until the verified GitHub adapter
observes the commit inside the base branch. ``publication`` rows in the
``pending`` state are polled by the worker: the worker schedules the
``publication.reconcile`` job itself, the job re-checks due publications through
:func:`app.services.github.resolve_publication` and moves each one to
``confirmed`` or, after a bounded number of transient failures, to
``reconcile_failed``.

Design notes:

* Polling never runs in the API/UI path: the request only stores a pending row
  and, if GitHub already observed the merge, records a confirmed publication.
* The poller is idempotent. A confirmed publication is never overwritten and a
  manual confirmation that happened first is left untouched.
* Only transient adapter errors (auth/not-found/transport/rate limit/invalid)
  count towards ``PUBLICATION_POLL_MAX_ATTEMPTS``. A merge that simply has not
  appeared in the base branch yet keeps the row pending without spending a
  failure, so a late merge is still picked up.
* ``PUBLICATION_POLL_INTERVAL=0`` disables polling entirely (manual only).
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

import httpx
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.pipeline import Job
from app.models.repository import Publication, RepositoryBinding
from app.models.task import Task
from app.models.work import Submission
from app.services import github, jobs, outbox
from app.services.auth import utcnow

JOB_KIND = "publication.reconcile"

# Adapter reasons that represent a real (but possibly temporary) failure rather
# than "the merge is not in the base branch yet".
TRANSIENT_REASONS = frozenset(
    {
        github.ERROR_AUTH,
        github.ERROR_NOT_FOUND,
        github.ERROR_UNREACHABLE,
        github.ERROR_RATE_LIMITED,
        github.ERROR_INVALID,
        github.ERROR_TOKEN,
    }
)

# A provenance mismatch will not heal by waiting: surface it for a human.
PERMANENT_REASONS = frozenset(
    {
        "merge_mismatch",
        "pull_request_mismatch",
        "publication_unverified",
        "rebase_required",
    }
)

# Tests inject an ``httpx`` transport here; the worker never sets it.
_transport_override: httpx.BaseTransport | None = None


def set_transport_override(transport: httpx.BaseTransport | None) -> None:
    global _transport_override
    _transport_override = transport


def _cutoff(moment: datetime, settings: Settings) -> datetime:
    return moment - timedelta(
        seconds=settings.publication_poll_interval
    )


def _backoff_seconds(publication: Publication, settings: Settings) -> int:
    delay = settings.publication_poll_interval * (
        2 ** min(max(publication.reconcile_attempts, 0), 5)
    )
    return min(delay, settings.publication_poll_backoff_cap_seconds)


def _is_due(
    publication: Publication, moment: datetime, settings: Settings
) -> bool:
    if publication.last_reconcile_at is None:
        return True
    return publication.last_reconcile_at <= moment - timedelta(
        seconds=_backoff_seconds(publication, settings)
    )


def _deadline_exceeded(publication: Publication, now: datetime) -> bool:
    return (
        publication.deadline_at is not None
        and publication.deadline_at <= now
    )


# --- Pending publication lifecycle -----------------------------------------


def create_pending_publication(
    db: Session,
    *,
    task: Task,
    binding: RepositoryBinding,
    submission: Submission | None,
    assignment_id: uuid.UUID | None = None,
    merged_sha: str,
    reviewed_head_sha: str,
    branch: str,
    actor_id: uuid.UUID,
    now: datetime,
    base_sha_at_create: str | None = None,
    ancestry_proof: dict | None = None,
    deadline_at: datetime | None = None,
    reason: str | None = None,
    method: str = "github_confirmed",
    checks_state: str = "unknown",
    state: str = "pending",
) -> Publication:
    publication = Publication(
        id=uuid.uuid4(),
        project_id=task.project_id,
        task_id=task.id,
        submission_id=submission.id if submission is not None else None,
        assignment_id=assignment_id,
        spec_revision_id=(
            submission.spec_revision_id if submission is not None else None
        ),
        branch=branch,
        head_sha=reviewed_head_sha,
        base_branch=binding.base_branch,
        merged_sha=merged_sha,
        reviewed_head_sha=reviewed_head_sha,
        repo_full_name=f"{binding.owner}/{binding.name}",
        base_branch_snapshot=binding.base_branch,
        base_sha_at_create=base_sha_at_create,
        ancestry_proof=ancestry_proof,
        deadline_at=deadline_at,
        reason=reason,
        confirmed_at=None,
        confirmed_by=actor_id,
        method=method,
        checks_state=checks_state,
        state=state,
        reconcile_attempts=0,
    )
    db.add(publication)
    db.flush()
    return publication


def record_confirmed_event(db: Session, publication: Publication) -> None:
    outbox.record_event(
        db,
        aggregate_type="publication",
        aggregate_id=publication.id,
        event_type="publication.confirmed",
        project_id=publication.project_id,
        payload={
            "publication_id": str(publication.id),
            "task_id": str(publication.task_id),
            "merged_sha": publication.merged_sha,
            "method": publication.method,
        },
    )


def mark_confirmed(
    db: Session,
    publication: Publication,
    *,
    method: str,
    checks_state: str,
    now: datetime,
    ancestry_proof: dict | None = None,
    base_sha_at_confirm: str | None = None,
) -> Publication:
    """Move a row to ``confirmed`` exactly once and emit the event."""

    if publication.state == "confirmed":
        return publication
    publication.state = "confirmed"
    publication.confirmed_at = now
    publication.method = method
    publication.checks_state = github.publication_checks_state(checks_state)
    publication.reconcile_error = None
    publication.reason = None
    if ancestry_proof is not None:
        publication.ancestry_proof = ancestry_proof
    if base_sha_at_confirm is not None:
        publication.base_sha_at_confirm = base_sha_at_confirm
    db.flush()
    record_confirmed_event(db, publication)
    return publication


def mark_needs_attention(
    db: Session,
    publication: Publication,
    *,
    reason: str,
    now: datetime,
) -> Publication:
    """Stop waiting and leave an explicit, auditable state for a human."""

    if publication.state == "confirmed":
        return publication
    publication.state = "needs_attention"
    publication.reason = reason
    publication.reconcile_error = reason[:128]
    publication.last_reconcile_at = now
    db.flush()
    outbox.record_event(
        db,
        aggregate_type="publication",
        aggregate_id=publication.id,
        event_type="publication.needs_attention",
        project_id=publication.project_id,
        payload={
            "publication_id": str(publication.id),
            "task_id": str(publication.task_id),
            "merged_sha": publication.merged_sha,
            "reason_code": reason,
        },
    )
    return publication


# --- Worker scheduling ------------------------------------------------------


def _due_condition(cutoff: datetime):
    return or_(
        Publication.last_reconcile_at.is_(None),
        Publication.last_reconcile_at <= cutoff,
    )


def enqueue_reconcile_if_due(
    db: Session,
    *,
    settings: Settings,
    now: datetime | None = None,
) -> int:
    """Schedule one ``publication.reconcile`` job when a pending row is due.

    Called by the worker tick, never by the API. A single due job is kept in the
    queue at a time so repeated ticks do not pile up duplicates.
    """

    if settings.publication_poll_interval <= 0:
        return 0
    moment = now or utcnow()
    candidates = list(
        db.execute(
            select(Publication)
            .where(
                Publication.state.in_(("pending", "claimed")),
                _due_condition(_cutoff(moment, settings)),
            )
            .order_by(
                Publication.last_reconcile_at.asc().nullsfirst(),
                Publication.id,
            )
            .limit(max(settings.publication_poll_batch * 10, 1))
        ).scalars()
    )
    if not any(_is_due(row, moment, settings) for row in candidates):
        return 0
    active = db.execute(
        select(Job.id)
        .where(
            Job.kind == JOB_KIND,
            Job.status.in_(("pending", "running")),
        )
        .limit(1)
    ).first()
    if active is not None:
        return 0
    jobs.enqueue_job(db, kind=JOB_KIND, payload={}, now=moment)
    db.commit()
    return 1


# --- Reconciliation ---------------------------------------------------------


def _renew(job: Job, settings: Settings, db: Session) -> None:
    if not job.lease_owner:
        return
    try:
        jobs.renew_lease(
            db,
            job_id=job.id,
            worker_id=job.lease_owner,
            lease_epoch=job.lease_epoch,
            extend_seconds=settings.job_lease_ttl_seconds,
        )
    except DomainError:
        # A lost lease is handled by the worker's finalize step; keep going so
        # the batch can still record facts for the remaining publications.
        return


def _fail_attempt(
    db: Session,
    publication: Publication,
    *,
    reason: str,
    settings: Settings,
    now: datetime,
) -> None:
    publication.reconcile_attempts += 1
    publication.last_reconcile_at = now
    publication.reconcile_error = reason[:128]
    if (
        publication.reconcile_attempts
        >= settings.publication_poll_max_attempts
    ):
        publication.state = "reconcile_failed"
        outbox.record_event(
            db,
            aggregate_type="publication",
            aggregate_id=publication.id,
            event_type="publication.reconcile_failed",
            project_id=publication.project_id,
            payload={
                "publication_id": str(publication.id),
                "task_id": str(publication.task_id),
                "merged_sha": publication.merged_sha,
                "reason_code": reason,
                "attempts": publication.reconcile_attempts,
            },
        )
    db.flush()


def _wait_attempt(
    db: Session, publication: Publication, *, reason: str, now: datetime
) -> None:
    publication.last_reconcile_at = now
    publication.reconcile_error = reason[:128]
    db.flush()


def _reconcile_one(
    db: Session,
    publication: Publication,
    *,
    settings: Settings,
    now: datetime,
) -> None:
    if _deadline_exceeded(publication, now):
        mark_needs_attention(
            db,
            publication,
            reason="merge_not_observed",
            now=now,
        )
        return

    binding = db.execute(
        select(RepositoryBinding).where(
            RepositoryBinding.project_id == publication.project_id,
        )
    ).scalar_one_or_none()
    expected_repo = publication.repo_full_name
    expected_base = publication.base_branch_snapshot
    if binding is None:
        mark_needs_attention(
            db, publication, reason="repository_not_bound", now=now
        )
        return
    if not binding.is_enabled:
        mark_needs_attention(
            db, publication, reason="repository_disabled", now=now
        )
        return
    current_repo = f"{binding.owner}/{binding.name}"
    if expected_repo and current_repo != expected_repo:
        mark_needs_attention(
            db, publication, reason="binding_changed", now=now
        )
        return
    if expected_base and binding.base_branch != expected_base:
        mark_needs_attention(
            db, publication, reason="binding_changed", now=now
        )
        return

    task = db.get(Task, publication.task_id)
    if task is None:
        mark_needs_attention(
            db, publication, reason="task_not_found", now=now
        )
        return

    proof = (
        publication.ancestry_proof
        if isinstance(publication.ancestry_proof, dict)
        else {}
    )
    task_files = proof.get("task_files")
    try:
        resolved = github.resolve_publication(
            db,
            binding,
            task,
            publication.merged_sha,
            settings=settings,
            transport=_transport_override,
            reviewed_head_sha=(
                publication.reviewed_head_sha or publication.head_sha
            ),
            base_sha_at_create=publication.base_sha_at_create,
            task_files=task_files
            if isinstance(task_files, list)
            else None,
            pr_number=proof.get("pr_number"),
        )
    except DomainError as exc:
        _fail_attempt(
            db,
            publication,
            reason=exc.reason_code or github.ERROR_UNREACHABLE,
            settings=settings,
            now=now,
        )
        return

    if resolved["status"] == "confirmed":
        mark_confirmed(
            db,
            publication,
            method="github_confirmed",
            checks_state=resolved["checks_state"],
            now=now,
            ancestry_proof=resolved.get("ancestry_proof"),
            base_sha_at_confirm=resolved.get("base_sha_at_confirm"),
        )
        return

    reason = resolved["reason_code"] or "publication_not_observed"
    if reason in PERMANENT_REASONS:
        mark_needs_attention(db, publication, reason=reason, now=now)
    elif reason in TRANSIENT_REASONS:
        _fail_attempt(
            db, publication, reason=reason, settings=settings, now=now
        )
    else:
        # The merge is not in the base branch yet. This is a normal
        # "keep waiting" outcome, not a spent failure.
        _wait_attempt(db, publication, reason=reason, now=now)


def handle_reconcile_job(
    db: Session,
    job: Job,
    *,
    settings: Settings,
    now: datetime | None = None,
) -> None:
    """Worker handler for ``publication.reconcile``.

    Selects due pending publications (at most one per project per tick, bounded
    by ``PUBLICATION_POLL_BATCH``), re-checks each through the verified adapter
    and persists the outcome. Runs inside the worker transaction; only
    ``flush()`` is used.
    """

    if settings.publication_poll_interval <= 0:
        return
    moment = now or utcnow()
    cutoff = _cutoff(moment, settings)
    candidates = list(
        db.execute(
            select(Publication)
            .where(
                Publication.state.in_(("pending", "claimed")),
                _due_condition(cutoff),
            )
            .order_by(
                Publication.last_reconcile_at.asc().nullsfirst(),
                Publication.id,
            )
            .limit(max(settings.publication_poll_batch * 10, 1))
        ).scalars()
    )

    seen_projects: set[uuid.UUID] = set()
    processed = 0
    for publication in candidates:
        if publication.project_id in seen_projects:
            continue
        if not _is_due(publication, moment, settings):
            continue
        seen_projects.add(publication.project_id)
        _renew(job, settings, db)
        _reconcile_one(db, publication, settings=settings, now=moment)
        processed += 1
        if processed >= settings.publication_poll_batch:
            break
