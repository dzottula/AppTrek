"""External L1 harness: project-scoped tokens and assignment leasing.

This module is the application layer behind ``/api/v1/harness``. Routers stay
thin: every authorisation step (token state, project/assignment scope, issuer
and executor membership, stops), every state machine transition and every audit
record lives here.

The harness never receives cookies and never runs shell/SQL: it can only pull a
scoped assignment, claim it with an optimistic version, submit a result, report
a blocker and ask for an independent review. Publication approval stays on the
existing human path.
"""

from __future__ import annotations

import hashlib
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.auth import ApiToken
from app.models.document import Document, DocumentRevision
from app.models.participant import Participant
from app.models.project import Project
from app.models.repository import Publication, RepositoryBinding
from app.models.task import Task
from app.services.specs import execution_revision, execution_revision_id
from app.models.work import (
    Assignment,
    AssignmentBlocker,
    Evidence,
    Review,
    ReviewResolution,
    Run,
    SpecRevision,
    Submission,
)
from app.security.tokens import (
    generate_token,
    hash_scoped_token,
    scoped_token_hashes,
)
from app.services import github, project_lead
from app.services import colleague_kind
from app.services import tasks as task_service
from app.services.audit import record_audit
from app.services.membership import (
    PROJECT_ADMIN_ROLES,
    active_membership,
)
from app.services.outbox import record_event
from app.services.stops import check_stop

HARNESS_SCOPES = frozenset(
    {
        "assignment:read",
        "assignment:claim",
        "submission:write",
        "blocker:write",
        "review:request",
        "coordination:read",
        "lead:manage",
    }
)
PROJECT_TOKEN_PREFIX = "ap_"
MAX_TOKEN_DAYS = 30


@dataclass
class HarnessPrincipal:
    token: ApiToken
    participant: Participant
    scopes: frozenset[str]

    @property
    def project_id(self) -> uuid.UUID:
        return self.token.project_id

    @property
    def assignment_id(self) -> uuid.UUID | None:
        return self.token.assignment_id


# --- errors -----------------------------------------------------------------


def _error(
    status_code: int, reason_code: str, message: str
) -> DomainError:
    return DomainError(
        status_code=status_code,
        reason_code=reason_code,
        message=message,
        reasons=[
            {
                "check": "authorization",
                "decision": "deny",
                "reason_code": reason_code,
                "message": message,
            }
        ],
    )


def _deny(
    db: Session,
    *,
    token: ApiToken | None,
    reason_code: str,
    message: str,
    status_code: int = 403,
    request_id: str | None = None,
    ip: str | None = None,
    project_id: uuid.UUID | None = None,
) -> None:
    record_audit(
        db,
        action="harness.deny",
        result="deny",
        actor_participant_id=(
            token.participant_id if token is not None else None
        ),
        target_type="api_token" if token is not None else None,
        target_id=str(token.id) if token is not None else None,
        project_id=project_id
        or (token.project_id if token is not None else None),
        reason=reason_code,
        request_id=request_id,
        ip=ip,
        details={"reason_code": reason_code},
    )
    db.commit()
    raise _error(status_code=status_code, reason_code=reason_code, message=message)


def _stale_version() -> DomainError:
    return _error(
        409,
        "stale_version",
        "the assignment version does not match the expected version",
    )


# --- token lookup / authentication -----------------------------------------


def find_api_token(
    db: Session, *, raw_token: str, settings: Settings
) -> ApiToken | None:
    return db.execute(
        select(ApiToken)
        .where(ApiToken.token_hash.in_(scoped_token_hashes(raw_token, settings)))
        .limit(1)
    ).scalar_one_or_none()


def authenticate(
    db: Session,
    *,
    raw_token: str,
    settings: Settings,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> HarnessPrincipal:
    token = find_api_token(db, raw_token=raw_token, settings=settings)
    if token is None:
        raise _error(401, "authentication_required", "authentication required")
    if token.project_id is None:
        _deny(
            db,
            token=token,
            reason_code="token_scope_mismatch",
            message="the token is not scoped to a project",
            request_id=request_id,
            ip=ip,
        )
    if token.revoked_at is not None:
        _deny(
            db,
            token=token,
            reason_code="token_revoked",
            message="the token has been revoked",
            request_id=request_id,
            ip=ip,
        )
    if token.expires_at is None or token.expires_at <= now:
        _deny(
            db,
            token=token,
            reason_code="token_expired",
            message="the token has expired",
            request_id=request_id,
            ip=ip,
        )
    participant = db.get(Participant, token.participant_id)
    if participant is None or participant.archived_at is not None:
        _deny(
            db,
            token=token,
            reason_code="token_scope_revoked",
            message="the token issuer is no longer active",
            request_id=request_id,
            ip=ip,
        )
    membership = active_membership(
        db,
        participant_id=token.participant_id,
        scope_kind="project",
        scope_id=token.project_id,
    )
    if membership is None:
        _deny(
            db,
            token=token,
            reason_code="token_scope_revoked",
            message="the token issuer is no longer a project member",
            request_id=request_id,
            ip=ip,
        )
    project = db.get(Project, token.project_id)
    if project is None or project.status != "active":
        _deny(
            db,
            token=token,
            reason_code="token_scope_revoked",
            message="the project is not active",
            request_id=request_id,
            ip=ip,
        )
    stop = check_stop(
        db,
        project_id=token.project_id,
        participant_id=participant.id,
    )
    if stop == "project_not_found":
        _deny(
            db,
            token=token,
            reason_code="token_scope_revoked",
            message="the project no longer exists",
            request_id=request_id,
            ip=ip,
        )
    if stop is not None:
        _deny(
            db,
            token=token,
            reason_code=stop,
            message=f"the harness is blocked by an active stop ({stop})",
            status_code=409,
            request_id=request_id,
            ip=ip,
        )

    token.last_used_at = now
    record_audit(
        db,
        action="api_token.used",
        result="allow",
        actor_participant_id=token.participant_id,
        target_type="api_token",
        target_id=str(token.id),
        project_id=token.project_id,
        request_id=request_id,
        ip=ip,
    )
    db.commit()
    return HarnessPrincipal(
        token=token,
        participant=participant,
        scopes=frozenset(token.scopes or []),
    )


def require_scope(principal: HarnessPrincipal, scope: str) -> None:
    if scope not in principal.scopes:
        raise _error(
            403,
            "insufficient_scope",
            f"the token is missing the '{scope}' scope",
        )


# --- token management -------------------------------------------------------


def _repository(db: Session, project_id: uuid.UUID, *, lock: bool = False):
    stmt = select(RepositoryBinding).where(
        RepositoryBinding.project_id == project_id, RepositoryBinding.is_enabled
    )
    if lock:
        stmt = stmt.with_for_update(read=True)
    return db.scalar(stmt)


def token_options(db: Session, project_id: uuid.UUID) -> dict:
    assignments = db.execute(
        select(Assignment.id, Task.number, Task.title)
        .join(Task, Task.id == Assignment.task_id)
        .where(Task.project_id == project_id, Task.archived_at.is_(None),
               Assignment.released_at.is_(None))
        .order_by(Task.number)
    )
    revisions = db.execute(
        select(Document.key, DocumentRevision.id, DocumentRevision.revision_number,
               DocumentRevision.sha256)
        .join(DocumentRevision, DocumentRevision.document_id == Document.id)
        .where(Document.project_id == project_id)
        .distinct(Document.key)
        .order_by(Document.key, DocumentRevision.revision_number.desc())
    )
    binding = _repository(db, project_id)
    return {
        "repository": github.repository_identity(binding) if binding else None,
        "assignments": [{"id": str(a), "number": n, "title": t} for a, n, t in assignments],
        "documents": [{"key": k, "id": str(r), "number": n, "sha256": sha}
                      for k, r, n, sha in revisions],
    }


def create_project_token(
    db: Session,
    *,
    project: Project,
    issuer: Participant,
    membership_role: str,
    name: str,
    scopes: list[str],
    assignment_id: uuid.UUID | None,
    expires_in_days: int,
    document_revision_ids: list[uuid.UUID] | None = None,
    repository_fingerprint: str | None = None,
    github_transport=None,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[ApiToken, str]:
    if membership_role not in PROJECT_ADMIN_ROLES:
        raise _error(
            403,
            "insufficient_role",
            "only a project owner or administrator may issue tokens",
        )
    requested = list(dict.fromkeys(scopes))
    unknown = sorted(set(requested) - HARNESS_SCOPES)
    if unknown:
        raise _error(
            422,
            "invalid_scopes",
            f"unknown harness scopes: {', '.join(unknown)}",
        )
    if not requested:
        raise _error(422, "invalid_scopes", "at least one scope is required")
    if "coordination:read" in requested and (len(requested) != 1 or assignment_id is not None):
        raise _error(422, "invalid_scopes", "coordination requires a separate project token")
    if expires_in_days < 1 or expires_in_days > MAX_TOKEN_DAYS:
        raise _error(
            422,
            "invalid_expiry",
            f"token lifetime must be 1..{MAX_TOKEN_DAYS} days",
        )

    assignment: Assignment | None = None
    if assignment_id is not None:
        assignment = db.execute(
            select(Assignment)
            .where(Assignment.id == assignment_id)
            .execution_options(populate_existing=True)
        ).scalar_one_or_none()
        if assignment is not None:
            # Review #2 concurrency: serialize token issuance with archiving
            # and disable. Lock order Colleague -> Participant -> Assignment
            # matches both archive entry points; the assignment state is
            # re-read after the locks so a concurrent archive is either seen
            # here (token refused) or sees the fresh token and revokes it.
            from app.models.gateway import Colleague

            db.execute(
                select(Colleague)
                .where(Colleague.participant_id == assignment.participant_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ).scalar_one_or_none()
            db.execute(
                select(Participant)
                .where(Participant.id == assignment.participant_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ).scalar_one_or_none()
            assignment = db.execute(
                select(Assignment)
                .where(Assignment.id == assignment_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ).scalar_one_or_none()
        if assignment is None:
            raise _error(404, "not_found", "assignment not found")
        task = db.get(Task, assignment.task_id)
        if task is None or task.project_id != project.id:
            raise _error(
                422,
                "invalid_assignment",
                "the assignment does not belong to this project",
            )
        if assignment.released_at is not None:
            raise _error(
                422,
                "invalid_assignment",
                "the assignment is no longer active",
            )
        # ADR-057: a token bound to a delegated assignment may leave AppTrek
        # only when the assignee is a registered active external colleague.
        try:
            colleague_kind.require_external_executor(
                db, assignment.participant_id, status_code=422
            )
        except DomainError as exc:
            record_audit(
                db,
                action="token.create",
                result="deny",
                actor_participant_id=issuer.id,
                target_type="assignment",
                target_id=str(assignment.id),
                project_id=project.id,
                reason=exc.reason_code,
                request_id=request_id,
                ip=ip,
                details={
                    "reason_code": exc.reason_code,
                    "assignment_id": str(assignment.id),
                },
            )
            db.commit()
            raise

    grants = document_revision_ids or []
    if grants:
        if assignment is None or "assignment:read" not in requested:
            raise _error(422, "invalid_document_grant", "documents require a bound read token")
        _documents(db, project.id, grants, settings.colleague_document_max_bytes)

    snapshot = None
    if repository_fingerprint:
        if assignment is None or "assignment:read" not in requested:
            raise _error(422, "invalid_repository_grant", "a bound read token is required")
        stop = check_stop(db, project_id=project.id, participant_id=assignment.participant_id)
        if stop:
            raise _error(409, stop, "the assignment is stopped")
        binding = _repository(db, project.id, lock=True)
        github.require_same_repository(binding, {"fingerprint": repository_fingerprint})
        base = github.base_sha(db, binding, settings=settings, transport=github_transport)
        if not base or not re.fullmatch(r"[a-fA-F0-9]{40}", base):
            raise _error(409, "base_unverified", "cannot resolve the configured base branch")
        snapshot = {**github.repository_identity(binding), "base_sha": base.lower()}

    lead_id = None
    if "lead:manage" in requested:
        if len(requested) != 1 or assignment_id or grants or snapshot:
            raise _error(422, "invalid_scopes", "project lead requires a separate token")
        lead_id = project_lead.provision(db, project, issuer, now, request_id, ip)
    raw_token = generate_token(PROJECT_TOKEN_PREFIX)
    token = ApiToken(
        id=uuid.uuid4(),
        lead_participant_id=lead_id,
        lead_version=project.lead_version if lead_id else None,
        participant_id=issuer.id,
        project_id=project.id,
        assignment_id=assignment_id,
        name=name,
        token_hash=hash_scoped_token(
            raw_token, settings.app_secret_key
        ),
        scopes=requested,
        document_revision_ids=grants,
        repository_snapshot=snapshot,
        created_at=now,
        expires_at=now + timedelta(days=expires_in_days),
    )
    db.add(token)
    record_audit(
        db,
        action="token.create",
        result="allow",
        actor_participant_id=issuer.id,
        target_type="api_token",
        target_id=str(token.id),
        project_id=project.id,
        request_id=request_id,
        ip=ip,
        details={
            "scopes": requested,
            "lead_participant_id": str(lead_id) if lead_id else None,
            "document_revision_ids": [str(item) for item in grants],
            "repository_snapshot": snapshot,
            "assignment_id": str(assignment_id) if assignment_id else None,
            "expires_in_days": expires_in_days,
        },
    )
    db.flush()
    return token, raw_token


def revoke_project_token(
    db: Session,
    *,
    project_id: uuid.UUID,
    token_id: uuid.UUID,
    actor: Participant,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> ApiToken:
    token = db.get(ApiToken, token_id)
    if token is None or token.project_id != project_id:
        raise _error(404, "not_found", "token not found")
    if token.revoked_at is None:
        token.revoked_at = now
    record_audit(
        db,
        action="token.revoke",
        result="allow",
        actor_participant_id=actor.id,
        target_type="api_token",
        target_id=str(token.id),
        project_id=project_id,
        request_id=request_id,
        ip=ip,
    )
    db.flush()
    return token


def token_dict(token: ApiToken) -> dict:
    return {
        "lead_participant_id": str(token.lead_participant_id) if token.lead_participant_id else None,
        "id": str(token.id),
        "project_id": str(token.project_id) if token.project_id else None,
        "assignment_id": str(token.assignment_id)
        if token.assignment_id
        else None,
        "name": token.name,
        "scopes": list(token.scopes or []),
        "document_revision_ids": [str(item) for item in token.document_revision_ids],
        "repository_snapshot": token.repository_snapshot,
        "created_at": _iso(token.created_at),
        "last_used_at": _iso(token.last_used_at),
        "expires_at": _iso(token.expires_at),
        "revoked_at": _iso(token.revoked_at),
    }


# --- assignment scope / lease ----------------------------------------------


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def _lease_ttl(settings: Settings) -> timedelta:
    return timedelta(minutes=settings.harness_claim_ttl_minutes)


def is_claim_active(assignment: Assignment, now: datetime) -> bool:
    return (
        assignment.claimed_at is not None
        and assignment.lease_expires_at is not None
        and assignment.lease_expires_at > now
        and assignment.claim_token_id is not None
    )


def assignment_state(assignment: Assignment, now: datetime) -> str:
    if assignment.released_at is not None:
        return "released"
    return "claimed" if is_claim_active(assignment, now) else "open"


def release_if_expired(
    db: Session,
    assignment: Assignment,
    *,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> bool:
    if (
        assignment.lease_expires_at is None
        or assignment.lease_expires_at > now
    ):
        return False
    assignment.claim_spec_revision_id = None
    assignment.claimed_at = None
    assignment.work_started_at = None
    assignment.lease_expires_at = None
    assignment.claim_token_id = None
    assignment.last_activity_at = now
    assignment.version += 1
    record_audit(
        db,
        action="assignment.claim_expired",
        result="allow",
        project_id=(
            db.get(Task, assignment.task_id).project_id
            if assignment.task_id
            else None
        ),
        target_type="assignment",
        target_id=str(assignment.id),
        request_id=request_id,
        ip=ip,
        details={"reason": "lease_timeout"},
    )
    return True


def _require_owner_membership(
    db: Session,
    *,
    assignment: Assignment,
    token: ApiToken,
    request_id: str | None,
    ip: str | None,
) -> None:
    membership = active_membership(
        db,
        participant_id=assignment.participant_id,
        scope_kind="project",
        scope_id=token.project_id,
    )
    if membership is None or membership.role == "viewer":
        _deny(
            db,
            token=token,
            reason_code="token_scope_revoked",
            message="the assignment owner is no longer a project member",
            project_id=token.project_id,
            request_id=request_id,
            ip=ip,
        )


def load_assignment(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    scope: str,
    lock: bool = False,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Assignment, Task]:
    require_scope(principal, scope)
    assignment = db.execute(
        select(Assignment).where(Assignment.id == assignment_id)
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if assignment is None:
        raise _error(404, "not_found", "assignment not found")
    task = db.get(Task, assignment.task_id)
    token = principal.token
    if task is None or task.project_id != token.project_id:
        _deny(
            db,
            token=token,
            reason_code="token_scope_mismatch",
            message="the assignment belongs to another project",
            request_id=request_id,
            ip=ip,
        )
    if token.assignment_id is not None and token.assignment_id != assignment.id:
        _deny(
            db,
            token=token,
            reason_code="token_scope_mismatch",
            message="the token is bound to a different assignment",
            request_id=request_id,
            ip=ip,
        )
    if lock:
        # DOG-01.5 H2: canonical lock order is installation -> project ->
        # Participant -> Task -> Assignment. The stop rows are locked BEFORE
        # the task/assignment rows, matching the archive entry points
        # (project -> Colleague -> Participant -> Task -> Assignment), so a
        # lifecycle change and a harness step can never deadlock: each of
        # them either completes first or observes the other's committed
        # result. Everything re-read below happens under the fresh locks.
        check_stop(
            db,
            project_id=task.project_id,
            participant_id=assignment.participant_id,
            lock=True,
        )
        task = db.execute(
            select(Task)
            .where(Task.id == assignment.task_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalar_one()
        assignment = db.execute(
            select(Assignment)
            .where(Assignment.id == assignment_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalar_one()
        if assignment is None:
            raise _error(404, "not_found", "assignment not found")
    _require_owner_membership(
        db, assignment=assignment, token=token, request_id=request_id, ip=ip
    )
    if token.repository_snapshot:
        if token.assignment_id != assignment.id:
            raise _error(403, "invalid_repository_grant", "missing assignment binding")
        github.require_same_repository(
            _repository(db, task.project_id, lock=lock), token.repository_snapshot,
        )
    stop = check_stop(db, project_id=task.project_id,
                      participant_id=assignment.participant_id, lock=lock)
    if stop:
        _deny(db, token=token, reason_code=stop, status_code=409,
              message="the assignment is stopped", request_id=request_id, ip=ip)
    _require_active_executor(
        db,
        token=token,
        assignment=assignment,
        task=task,
        request_id=request_id,
        ip=ip,
    )
    return assignment, task


def require_replay_executor(
    db: Session,
    *,
    principal: "HarnessPrincipal",
    assignment_id: uuid.UUID,
    request_id: str | None = None,
    ip: str | None = None,
) -> Assignment | None:
    """Review: a stored idempotent success must not be replayed blindly.

    Before returning a cached 200 the server re-checks the CURRENT state:
    the executor is still an active external colleague (participant not
    archived) and the assignment is still active. If the colleague was
    disabled or archived after the original call, the replay is refused
    with the same error a fresh call would get.
    """

    assignment = db.execute(
        select(Assignment)
        .where(Assignment.id == assignment_id)
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if assignment is None:
        return None
    task = db.get(Task, assignment.task_id)
    if task is None:
        return None
    _require_active_executor(
        db,
        token=principal.token,
        assignment=assignment,
        task=task,
        request_id=request_id,
        ip=ip,
    )
    if assignment.released_at is not None:
        raise _error(
            409, "invalid_transition", "the assignment is no longer active"
        )
    return assignment


def _owns_assignment(principal: HarnessPrincipal, assignment: Assignment) -> bool:
    # Binding limits scope. Only the winner of claim owns the lease.
    return assignment.claim_token_id == principal.token.id


def _as_claimed_conflict() -> DomainError:
    return _error(
        409, "already_claimed", "the assignment is claimed by another harness"
    )


def _not_claimed() -> DomainError:
    return _error(
        409, "not_claimed", "the assignment must be claimed first"
    )


def _require_active_executor(
    db: Session,
    *,
    token: ApiToken,
    assignment: Assignment,
    task: Task,
    request_id: str | None,
    ip: str | None,
) -> None:
    """ADR-057 + DOG-01: every execution step requires an active external
    colleague as the AI executor. A disabled or archived colleague is refused
    here — details, claim, renew, submit, preflight, blockers and review
    requests all go through this check on the server."""

    try:
        colleague_kind.require_external_executor(
            db, assignment.participant_id, status_code=403
        )
    except DomainError as exc:
        _deny(
            db,
            token=token,
            reason_code=exc.reason_code,
            message=exc.message,
            status_code=403,
            request_id=request_id,
            ip=ip,
            project_id=task.project_id,
        )


# --- serializers ------------------------------------------------------------


def assignment_summary(
    db: Session, assignment: Assignment, task: Task, now: datetime
) -> dict:
    return {
        "id": str(assignment.id),
        "project_id": str(task.project_id),
        "task_id": str(task.id),
        "participant_id": str(assignment.participant_id),
        "role": assignment.role,
        "status": assignment_state(assignment, now),
        "version": assignment.version,
        "assigned_at": _iso(assignment.assigned_at),
        "claimed_at": _iso(assignment.claimed_at),
        "claim_spec_revision_id": (
            str(assignment.claim_spec_revision_id) if assignment.claim_spec_revision_id else None
        ),
        "lease_expires_at": _iso(assignment.lease_expires_at),
        "last_activity_at": _iso(assignment.last_activity_at),
        "work_started_at": _iso(assignment.work_started_at),
        "released_at": _iso(assignment.released_at),
        "task": {
            "id": str(task.id),
            "number": task.number,
            "title": task.title,
            "state": task.state,
            "version": task.version,
            "risk": task.risk,
            "autonomy": task.autonomy,
            "formality": task.formality,
            "archived": task.archived_at is not None,
        },
    }


def spec_dict(spec: SpecRevision | None) -> dict | None:
    if spec is None:
        return None
    return {
        "id": str(spec.id),
        "number": spec.number,
        "body": spec.body,
        "criteria": spec.criteria,
        "created_by": str(spec.created_by),
        "created_at": _iso(spec.created_at),
    }


def _documents(db: Session, project_id: uuid.UUID, ids: list[uuid.UUID], limit: int) -> list[dict]:
    """Fetch only immutable revisions authorized by the token issuer."""
    if not ids:
        return []
    query = (
        select(Document, DocumentRevision)
        .join(DocumentRevision, DocumentRevision.document_id == Document.id)
        .where(Document.project_id == project_id, DocumentRevision.id.in_(ids))
        .order_by(Document.key)
    )
    rows = db.execute(query).all()
    if len(rows) != len(ids) or len({doc.id for doc, _ in rows}) != len(ids):
        raise _error(422, "invalid_document_grant", "select one project revision per document")
    if sum(len(rev.content.encode("utf-8")) for _, rev in rows) > limit:
        raise _error(422, "context_too_large", "document context exceeds the byte limit")
    result = []
    for doc, rev in rows:
        meta = {
            "id": str(rev.id), "number": rev.revision_number, "sha256": rev.sha256,
            "source": rev.source, "created_at": _iso(rev.created_at),
        }
        result.append({
            "id": str(doc.id), "key": doc.key, "title": doc.title,
            "path": doc.path, "source_kind": doc.source_kind,
            "latest_revision": {**meta, "content": rev.content},
            "revisions": [meta],
        })
    return result


def assignment_detail(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment: Assignment,
    task: Task,
    now: datetime,
    settings: Settings,
) -> dict:
    payload = assignment_summary(db, assignment, task, now)
    spec = execution_revision(db, task.id)
    if task.spec_state is not None and is_claim_active(assignment, now) and assignment.claim_spec_revision_id:
        spec = db.scalar(select(SpecRevision).where(
            SpecRevision.id == assignment.claim_spec_revision_id, SpecRevision.task_id == task.id,
        ))
        payload["approved_spec_revision_id"] = str(task.approved_spec_revision_id) if task.approved_spec_revision_id else None
    payload["repository_snapshot"] = principal.token.repository_snapshot
    payload["token_bound_to_assignment"] = principal.assignment_id == assignment.id
    payload["task"]["description"] = task.description
    payload["spec_revision"] = spec_dict(spec)
    grants = principal.token.document_revision_ids if (
        principal.assignment_id == assignment.id and assignment.released_at is None
        and task.archived_at is None
    ) else []
    payload["context_documents"] = _documents(
        db, task.project_id, grants, settings.colleague_document_max_bytes
    )
    payload["limits"] = {
        "autonomy_ceiling": assignment.autonomy_ceiling,
        "effective_autonomy": task_service.effective_autonomy(db, task),
        "risk": task.risk,
        "autonomy": task.autonomy,
        "formality": task.formality,
        "claim_ttl_minutes": settings.harness_claim_ttl_minutes,
    }
    payload["blockers"] = [
        blocker_dict(blocker)
        for blocker in _blockers(db, assignment.id)
        if blocker.resolved_at is None
    ]
    return payload


def blocker_dict(blocker: AssignmentBlocker) -> dict:
    return {
        "id": str(blocker.id),
        "assignment_id": str(blocker.assignment_id),
        "project_id": str(blocker.project_id),
        "reason": blocker.reason,
        "needs_human": blocker.needs_human,
        "links": list(blocker.links or []),
        "created_by": str(blocker.created_by),
        "created_at": _iso(blocker.created_at),
        "resolved_at": _iso(blocker.resolved_at),
        "resolved_by": str(blocker.resolved_by)
        if blocker.resolved_by
        else None,
        "resolution_comment": blocker.resolution_comment,
    }


def _blockers(db: Session, assignment_id: uuid.UUID) -> list[AssignmentBlocker]:
    return list(
        db.execute(
            select(AssignmentBlocker)
            .where(AssignmentBlocker.assignment_id == assignment_id)
            .order_by(AssignmentBlocker.created_at)
        ).scalars()
    )


# --- harness operations -----------------------------------------------------


def coordination_page(db: Session, principal: HarnessPrincipal, after: int) -> dict:
    """Current actionable facts, never event payloads, task bodies or credentials."""
    require_scope(principal, "coordination:read")
    project = principal.project_id
    member = active_membership(db, participant_id=principal.token.participant_id,
                               scope_kind="project", scope_id=project)
    if (member is None or member.role not in PROJECT_ADMIN_ROLES or principal.assignment_id
            or principal.scopes != {"coordination:read"}):
        raise _error(403, "insufficient_role", "project admin required")
    spec = execution_revision_id()
    latest = (select(Submission.id).where(Submission.task_id == Task.id, Submission.team_revision == Task.team_revision, Submission.spec_revision_id == spec)
              .order_by(Submission.created_at.desc(), Submission.id.desc())
              .correlate(Task).limit(1).scalar_subquery())
    changes = (select(Review.id).where(
        Review.submission_id == latest, Review.verdict.in_(("reject", "request_changes")),
        ~select(ReviewResolution.id).where(ReviewResolution.review_id == Review.id).exists(),
    ).order_by(Review.created_at.desc(), Review.id.desc()).correlate(Task).limit(1).scalar_subquery())
    approved = (select(Review.id).where(Review.submission_id == latest, Review.verdict == "approve")
                .order_by(Review.created_at.desc(), Review.id.desc()).correlate(Task).limit(1).scalar_subquery())
    blocked = (select(AssignmentBlocker.id).join(Assignment)
               .where(Assignment.task_id == Task.id, Assignment.released_at.is_(None),
                      AssignmentBlocker.project_id == project, AssignmentBlocker.resolved_at.is_(None))
               .order_by(AssignmentBlocker.created_at.desc(), AssignmentBlocker.id.desc())
               .correlate(Task).limit(1).scalar_subquery())
    rows = db.execute(select(
        Task.id, Task.number, Task.title, Task.state, Task.version, Task.risk,
        Task.assignee_participant_id, latest.label("submission_id"), approved.label("approved_review_id"),
        blocked.label("blocker_id"), changes.label("changes_id"),
    ).where(Task.project_id == project, Task.archived_at.is_(None), Task.number > after,
            Task.state != "done").order_by(Task.number).limit(101)).mappings().all()
    return {"project_id": project, "tasks": [dict(row) for row in rows[:100]],
            "next": rows[99]["number"] if len(rows) > 100 else None}


def list_assignments(
    db: Session,
    *,
    principal: HarnessPrincipal,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> list[tuple[Assignment, Task]]:
    require_scope(principal, "assignment:read")
    token = principal.token
    stmt = (
        select(Assignment, Task)
        .join(Task, Task.id == Assignment.task_id)
        .where(
            Task.project_id == token.project_id,
            Task.archived_at.is_(None),
            Assignment.released_at.is_(None),
        )
        .order_by(Assignment.assigned_at, Assignment.id)
        .with_for_update(of=Assignment)
    )
    if token.assignment_id is not None:
        stmt = stmt.where(Assignment.id == token.assignment_id)
    rows = list(db.execute(stmt).all())
    result: list[tuple[Assignment, Task]] = []
    for assignment, task in rows:
        if release_if_expired(
            db, assignment, now=now, request_id=request_id, ip=ip
        ):
            db.flush()
        membership = active_membership(
            db,
            participant_id=assignment.participant_id,
            scope_kind="project",
            scope_id=token.project_id,
        )
        if membership is None or membership.role == "viewer":
            continue
        try:
            colleague_kind.require_external_executor(
                db, assignment.participant_id, status_code=403
            )
        except DomainError as exc:
            # A disabled/archived executor's own token is refused outright;
            # an unbound overview token simply does not list that assignment.
            if token.assignment_id is not None:
                _deny(
                    db,
                    token=token,
                    reason_code=exc.reason_code,
                    message=exc.message,
                    status_code=403,
                    request_id=request_id,
                    ip=ip,
                    project_id=token.project_id,
                )
            continue
        result.append((assignment, task))
    return result


def get_assignment(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Assignment, Task]:
    assignment, task = load_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        scope="assignment:read",
        lock=True,
        request_id=request_id,
        ip=ip,
    )
    release_if_expired(db, assignment, now=now, request_id=request_id, ip=ip)
    return assignment, task


def claim_assignment(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    expected_version: int,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Assignment, Task]:
    assignment, task = load_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        scope="assignment:claim",
        lock=True,
        request_id=request_id,
        ip=ip,
    )
    from app.services.task_dependencies import blocking_predecessors

    if blocking_predecessors(db, task, lock=True):
        raise _error(409, "task_dependencies_open", "task prerequisites are incomplete")
    # ADR-057: the claim hands the task to an external executor. An AI
    # assignee must be a registered active external colleague; load_assignment
    # already enforces this for every harness operation (DOG-01), the check is
    # kept explicit here for readers of the claim flow.
    release_if_expired(db, assignment, now=now, request_id=request_id, ip=ip)
    if assignment.released_at is not None:
        raise _error(
            409, "invalid_transition", "the assignment is no longer active"
        )
    if is_claim_active(assignment, now):
        if assignment.claim_token_id != principal.token.id:
            raise _as_claimed_conflict()
    spec = execution_revision(db, task.id)
    if task.spec_state is not None and spec is None:
        raise _error(409, "spec_approval_required", "approve a specification before claiming")
    # Pre-spec claims may report a blocker but cannot submit or renew.
    pin = spec.id if spec else None
    if is_claim_active(assignment, now) and assignment.claim_spec_revision_id == pin:
        return assignment, task
    if assignment.version != expected_version:
        raise _stale_version()

    assignment.claim_spec_revision_id = pin
    assignment.claimed_at = now
    assignment.work_started_at = None
    assignment.lease_expires_at = now + _lease_ttl(settings)
    assignment.last_activity_at = now
    assignment.claim_token_id = principal.token.id
    assignment.version += 1
    record_audit(
        db,
        action="assignment.claim",
        result="allow",
        actor_participant_id=principal.token.participant_id,
        target_type="assignment",
        target_id=str(assignment.id),
        project_id=task.project_id,
        request_id=request_id,
        ip=ip,
        details={"version": assignment.version, "spec_revision_id": str(pin) if pin else None},
    )
    record_event(
        db,
        aggregate_type="assignment",
        aggregate_id=assignment.id,
        event_type="assignment.claimed",
        project_id=task.project_id,
        payload={
            "assignment_id": str(assignment.id),
            "task_id": str(task.id),
            "version": assignment.version,
        },
        now=now,
    )
    db.flush()
    return assignment, task


def _require_claim_spec(db: Session, assignment: Assignment) -> SpecRevision:
    spec = execution_revision(db, assignment.task_id)
    if spec is None or spec.id != assignment.claim_spec_revision_id:
        raise _error(409, "stale_spec", "read the new specification and claim again")
    return spec


def finish_preflight(
    db: Session, *, principal: HarnessPrincipal, assignment_id: uuid.UUID,
    expected_version: int, report, now: datetime, settings: Settings,
    request_id: str | None = None, ip: str | None = None,
) -> tuple[Assignment, Task]:
    """Record a client-reported digest, never evidence or a workflow decision."""
    require_scope(principal, "assignment:read")
    if principal.assignment_id != assignment_id:
        raise _error(403, "invalid_assignment", "preflight requires an assignment-bound token")
    assignment, task = load_assignment(
        db, principal=principal, assignment_id=assignment_id,
        scope="assignment:claim", lock=True, request_id=request_id, ip=ip,
    )
    if (assignment.released_at is not None or not is_claim_active(assignment, now)
            or not _owns_assignment(principal, assignment)):
        raise _not_claimed()
    if assignment.version != expected_version:
        raise _stale_version()
    spec = _require_claim_spec(db, assignment)
    docs = _documents(db, task.project_id, principal.token.document_revision_ids,
                      settings.colleague_document_max_bytes)
    lines = [f"{spec.id}:{hashlib.sha256(spec.body.encode('utf-8')).hexdigest()}"]
    for doc in docs:
        rev = doc["latest_revision"]
        lines.append(f"{rev['id']}:{rev['sha256']}")
    digest = hashlib.sha256("\n".join(sorted(lines)).encode("ascii")).hexdigest()
    if report.spec_revision_id != spec.id or report.manifest_sha256 != digest:
        raise _error(409, "manifest_mismatch", "preflight did not match authorized inputs")
    assignment.claimed_at = assignment.lease_expires_at = None
    assignment.work_started_at = None
    assignment.claim_token_id = assignment.claim_spec_revision_id = None
    assignment.last_activity_at = now
    assignment.version += 1
    record_audit(
        db, action="assignment.preflight", result="allow",
        actor_participant_id=principal.token.participant_id,
        target_type="assignment", target_id=str(assignment.id),
        project_id=task.project_id, request_id=request_id, ip=ip,
        details={"version": assignment.version, "spec_revision_id": str(spec.id),
                 "manifest_sha256": digest, "documents": len(docs), "source": "client"},
    )
    db.flush()
    return assignment, task


def renew_assignment(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    expected_version: int,
    work_started: bool = False,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Assignment, Task]:
    assignment, task = load_assignment(
        db, principal=principal, assignment_id=assignment_id,
        scope="assignment:claim", lock=True, request_id=request_id, ip=ip,
    )
    if (assignment.released_at is not None or not is_claim_active(assignment, now)
            or not _owns_assignment(principal, assignment)):
        raise _not_claimed()
    if assignment.version != expected_version:
        raise _stale_version()
    _require_claim_spec(db, assignment)
    from app.services.task_dependencies import blocking_predecessors

    if work_started and (task.state != "in_progress" or blocking_predecessors(db, task, lock=True)):
        raise _error(409, "work_start_unavailable", "task must be in progress with completed predecessors")
    if work_started and assignment.work_started_at is None:
        assignment.work_started_at = now
        record_audit(
            db, action="assignment.work_started", result="allow",
            actor_participant_id=principal.token.participant_id, target_type="assignment",
            target_id=str(assignment.id), project_id=task.project_id, request_id=request_id, ip=ip,
        )
        record_event(
            db, aggregate_type="assignment", aggregate_id=assignment.id,
            event_type="assignment.work_started", project_id=task.project_id,
            payload={"task_id": str(task.id)}, now=now,
        )
    _touch_lease(assignment, now=now, settings=settings)
    record_audit(
        db, action="assignment.renew", result="allow",
        actor_participant_id=principal.token.participant_id,
        target_type="assignment", target_id=str(assignment.id),
        project_id=task.project_id, request_id=request_id, ip=ip,
        details={"version": assignment.version},
    )
    db.flush()
    return assignment, task


def _touch_lease(
    assignment: Assignment, *, now: datetime, settings: Settings
) -> None:
    assignment.last_activity_at = now
    assignment.version += 1
    if is_claim_active(assignment, now):
        assignment.lease_expires_at = now + _lease_ttl(settings)


def _harness_evidence(
    db: Session,
    *,
    principal: HarnessPrincipal,
    task: Task,
    submission: Submission,
    body,
    now: datetime,
    request_id: str | None,
    ip: str | None,
) -> None:
    by_key: dict[str, list] = {}
    for item in body.evidence:
        if item.criterion:
            by_key.setdefault(item.criterion, []).append(item)
    reported = {criterion.key for criterion in body.criteria}
    for criterion in body.criteria:
        entries = by_key.get(criterion.key) or []
        if entries:
            for entry in entries:
                _create_evidence(
                    db,
                    principal=principal,
                    task=task,
                    submission=submission,
                    criterion=criterion.key,
                    kind=entry.kind,
                    uri_or_text=entry.uri_or_text,
                    hash_value=entry.hash,
                    status=entry.status,
                    now=now,
                    request_id=request_id,
                    ip=ip,
                )
        else:
            _create_evidence(
                db,
                principal=principal,
                task=task,
                submission=submission,
                criterion=criterion.key,
                kind="harness",
                uri_or_text=f"{body.branch}@{body.head_sha}",
                hash_value=None,
                status=criterion.status,
                now=now,
                request_id=request_id,
                ip=ip,
            )
    # Record any evidence the harness supplied outside the reported criteria
    # (for example a spec without criteria, or extra logs) instead of dropping
    # it silently.
    for entry in body.evidence:
        if entry.criterion and entry.criterion in reported:
            continue
        _create_evidence(
            db,
            principal=principal,
            task=task,
            submission=submission,
            criterion=entry.criterion,
            kind=entry.kind,
            uri_or_text=entry.uri_or_text,
            hash_value=entry.hash,
            status=entry.status,
            now=now,
            request_id=request_id,
            ip=ip,
        )
    if not body.criteria and not body.evidence:
        # A spec without criteria still needs an evidence row for the review
        # gate; the harness records the submitted commit as the artefact.
        _create_evidence(
            db,
            principal=principal,
            task=task,
            submission=submission,
            criterion=None,
            kind="harness",
            uri_or_text=f"{body.branch}@{body.head_sha}",
            hash_value=None,
            status="passed",
            now=now,
            request_id=request_id,
            ip=ip,
        )


def _create_evidence(
    db: Session,
    *,
    principal: HarnessPrincipal,
    task: Task,
    submission: Submission,
    criterion: str | None,
    kind: str,
    uri_or_text: str,
    hash_value: str | None,
    status: str,
    now: datetime,
    request_id: str | None,
    ip: str | None,
) -> Evidence:
    return task_service.create_evidence(
        db,
        actor=principal.participant,
        task_id=task.id,
        kind=kind,
        uri_or_text=uri_or_text,
        hash_value=hash_value,
        now=now,
        submission_id=submission.id,
        criterion=criterion,
        status=status,
        source_kind="harness",
        source_ref=None,
        request_id=request_id,
        ip=ip,
    )


def submit_assignment(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    body,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Submission, Assignment, Task]:
    assignment, task = load_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        scope="submission:write",
        lock=True,
        request_id=request_id,
        ip=ip,
    )
    release_if_expired(db, assignment, now=now, request_id=request_id, ip=ip)
    if assignment.released_at is not None:
        raise _error(
            409, "invalid_transition", "the assignment is no longer active"
        )
    if not _owns_assignment(principal, assignment):
        raise _not_claimed()
    if assignment.version != body.version:
        raise _stale_version()

    spec = _require_claim_spec(db, assignment)
    if principal.token.repository_snapshot and not re.fullmatch(r"[0-9a-fA-F]{40}", body.head_sha):
        raise _error(422, "full_sha_required", "a full commit SHA is required")
    provided = [
        {"key": criterion.key, "status": criterion.status}
        for criterion in body.criteria
    ]
    payload = {
        "head_sha": body.head_sha,
        "branch": body.branch,
        "criteria": provided,
        "evidence": [item.model_dump(mode="json") for item in body.evidence],
        "source": "harness",
    }
    report_markdown = getattr(body, "report_markdown", None)
    if report_markdown is not None:
        payload["report_markdown"] = report_markdown
    links = getattr(body, "links", None)
    if links:
        payload["links"] = links
    summary = body.summary or f"{body.branch}@{body.head_sha[:12]}"
    submission = task_service.create_submission(
        db,
        actor=principal.participant,
        task_id=task.id,
        summary=summary,
        payload=payload,
        now=now,
        on_behalf_of=assignment.participant_id,
        repository_snapshot=principal.token.repository_snapshot,
        spec_revision_id=spec.id if spec is not None else None,
        external_run=True,
        run_started_at=assignment.work_started_at,
        request_id=request_id,
        ip=ip,
    )
    _harness_evidence(
        db,
        principal=principal,
        task=task,
        submission=submission,
        body=body,
        now=now,
        request_id=request_id,
        ip=ip,
    )
    assignment.work_started_at = None
    _touch_lease(assignment, now=now, settings=settings)
    record_audit(
        db,
        action="assignment.submission",
        result="allow",
        actor_participant_id=principal.token.participant_id,
        target_type="assignment",
        target_id=str(assignment.id),
        project_id=task.project_id,
        request_id=request_id,
        ip=ip,
        details={
            "submission_id": str(submission.id),
            "version": assignment.version,
        },
    )
    db.flush()
    return submission, assignment, task


def create_blocker(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    body,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[AssignmentBlocker, Assignment, Task]:
    assignment, task = load_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        scope="blocker:write",
        lock=True,
        request_id=request_id,
        ip=ip,
    )
    release_if_expired(db, assignment, now=now, request_id=request_id, ip=ip)
    if assignment.released_at is not None:
        raise _error(
            409, "invalid_transition", "the assignment is no longer active"
        )
    if not _owns_assignment(principal, assignment):
        raise _not_claimed()
    if assignment.version != body.version:
        raise _stale_version()

    blocker = AssignmentBlocker(
        id=uuid.uuid4(),
        assignment_id=assignment.id,
        project_id=task.project_id,
        reason=body.reason,
        needs_human=body.needs_human,
        links=list(body.links),
        created_by=principal.token.participant_id,
        created_at=now,
    )
    db.add(blocker)
    _touch_lease(assignment, now=now, settings=settings)
    record_audit(
        db,
        action="assignment.blocker",
        result="allow",
        actor_participant_id=principal.token.participant_id,
        target_type="assignment",
        target_id=str(assignment.id),
        project_id=task.project_id,
        request_id=request_id,
        ip=ip,
        details={"blocker_id": str(blocker.id)},
    )
    record_event(
        db,
        aggregate_type="assignment",
        aggregate_id=assignment.id,
        event_type="assignment.blocker",
        project_id=task.project_id,
        payload={
            "assignment_id": str(assignment.id),
            "task_id": str(task.id),
            "blocker_id": str(blocker.id),
            "needs_human": blocker.needs_human,
        },
        now=now,
    )
    db.flush()
    return blocker, assignment, task


def request_review(
    db: Session,
    *,
    principal: HarnessPrincipal,
    submission_id: uuid.UUID,
    expected_version: int,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[Submission, Assignment, Task]:
    require_scope(principal, "review:request")
    submission = db.get(Submission, submission_id)
    if submission is None:
        raise _error(404, "not_found", "submission not found")
    token = principal.token
    task = db.get(Task, submission.task_id)
    if task is None or task.project_id != token.project_id:
        _deny(
            db,
            token=token,
            reason_code="token_scope_mismatch",
            message="the submission belongs to another project",
            request_id=request_id,
            ip=ip,
        )
    # Pin the assignment id, never switch to a replacement while waiting.
    # Use the same scoped, stop-aware locked read as claim/renew/submit.
    assignment_id = db.scalar(
        select(Assignment.id).where(
            Assignment.task_id == task.id,
            Assignment.released_at.is_(None),
        )
    )
    if assignment_id is None:
        raise _error(409, "not_assigned", "no active assignment for this task")
    assignment, task = load_assignment(
        db, principal=principal, assignment_id=assignment_id,
        scope="review:request", lock=True, request_id=request_id, ip=ip,
    )
    if assignment.released_at is not None or task.id != submission.task_id:
        raise _error(409, "not_assigned", "the original assignment is no longer active")
    release_if_expired(
        db, assignment, now=now, request_id=request_id, ip=ip
    )
    if not _owns_assignment(principal, assignment):
        raise _not_claimed()
    if assignment.version != expected_version:
        raise _stale_version()

    spec = _require_claim_spec(db, assignment)
    latest = task_service._latest_submission_for_spec(
        db, task_id=task.id, spec_revision_id=spec.id
    )
    run = db.get(Run, submission.run_id) if submission.run_id else None
    if (run is None or run.assignment_id != assignment.id
            or latest is None or latest.id != submission.id):
        raise _error(409, "stale_submission", "request review of the latest assigned submission")

    task = task_service.run_command(
        db,
        actor=principal.participant,
        task_id=task.id,
        command="submit_review",
        expected_version=task.version,
        assignee_participant_id=None,
        reason="harness requested an independent review",
        now=now,
        request_id=request_id,
        ip=ip,
    )
    _touch_lease(assignment, now=now, settings=settings)
    record_audit(
        db,
        action="assignment.review_requested",
        result="allow",
        actor_participant_id=token.participant_id,
        target_type="assignment",
        target_id=str(assignment.id),
        project_id=task.project_id,
        request_id=request_id,
        ip=ip,
        details={
            "submission_id": str(submission.id),
            "version": assignment.version,
        },
    )
    db.flush()
    return submission, assignment, task


def assignment_status(
    db: Session,
    *,
    principal: HarnessPrincipal,
    assignment_id: uuid.UUID,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> dict:
    assignment, task = load_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        scope="assignment:read",
        lock=True,
        request_id=request_id,
        ip=ip,
    )
    release_if_expired(db, assignment, now=now, request_id=request_id, ip=ip)

    submission = db.execute(
        select(Submission)
        .where(Submission.task_id == task.id, Submission.team_revision == task.team_revision)
        .order_by(Submission.created_at.desc(), Submission.id.desc())
        .limit(1)
    ).scalar_one_or_none()
    reviews = []
    blocking_review = None
    if submission is not None:
        reviews = list(
            db.execute(
                select(Review)
                .where(Review.submission_id == submission.id)
                .order_by(Review.created_at)
            ).scalars()
        )
        blocking_review = next(
            (
                review
                for review in reviews
                if review.verdict in ("request_changes", "reject")
                and db.execute(
                    select(ReviewResolution.id)
                    .where(ReviewResolution.review_id == review.id)
                    .limit(1)
                ).first()
                is None
            ),
            None,
        )
    publication = db.execute(
        select(Publication)
        .where(Publication.task_id == task.id)
        .order_by(Publication.confirmed_at.desc(), Publication.id.desc())
        .limit(1)
    ).scalar_one_or_none()
    blockers = _blockers(db, assignment.id)
    active_blocker = next(
        (blocker for blocker in blockers if blocker.resolved_at is None), None
    )

    waiting: list[str] = []
    if active_blocker is not None:
        waiting.append("human_blocker")
    if task.state == "in_progress" and submission is None:
        waiting.append("submission")
    if task.state == "in_review":
        waiting.append("independent_review")
    if blocking_review is not None:
        waiting.append("review_changes")
    if task.state == "done":
        confirmed = publication is not None and publication.state == "confirmed"
        if not confirmed:
            waiting.append("publication")
    if not waiting:
        waiting.append("none")

    from app.services.result_review import instructions

    return {
        "assignment": assignment_summary(db, assignment, task, now),
        "task": {
            "id": str(task.id),
            "state": task.state,
            "version": task.version,
            "done_at": _iso(task.done_at),
        },
        "submission": submission_dict(submission),
        "reviews": [review_dict(review) for review in reviews],
        "rework": instructions(db, task, submission.id) if submission is not None else None,
        "publication": publication_dict(publication),
        "blockers": [blocker_dict(blocker) for blocker in blockers],
        "waiting": waiting,
    }


def submission_dict(submission: Submission | None) -> dict | None:
    if submission is None:
        return None
    return {
        "id": str(submission.id),
        "task_id": str(submission.task_id),
        "run_id": str(submission.run_id),
        "spec_revision_id": str(submission.spec_revision_id),
        "summary": submission.summary,
        "repository_snapshot": submission.repository_snapshot,
        "payload": submission.payload,
        "created_by": str(submission.created_by),
        "executor_participant_id": str(submission.executor_participant_id)
        if submission.executor_participant_id
        else None,
        "created_at": _iso(submission.created_at),
    }


def review_dict(review: Review) -> dict:
    return {
        "id": str(review.id),
        "submission_id": str(review.submission_id),
        "reviewer_participant_id": str(review.reviewer_participant_id),
        "verdict": review.verdict,
        "comment": review.comment,
        "created_at": _iso(review.created_at),
    }


def publication_dict(publication: Publication | None) -> dict | None:
    if publication is None:
        return None
    return {
        "id": str(publication.id),
        "state": publication.state,
        "method": publication.method,
        "branch": publication.branch,
        "head_sha": publication.head_sha,
        "reviewed_head_sha": publication.reviewed_head_sha,
        "merged_sha": publication.merged_sha,
        "checks_state": publication.checks_state,
        "confirmed_at": _iso(publication.confirmed_at),
    }


def resolve_blocker(
    db: Session,
    *,
    project_id: uuid.UUID,
    assignment_id: uuid.UUID,
    blocker_id: uuid.UUID,
    actor: Participant,
    comment: str | None,
    now: datetime,
    settings: Settings,
    request_id: str | None = None,
    ip: str | None = None,
) -> tuple[AssignmentBlocker, Assignment, Task]:
    blocker = db.get(AssignmentBlocker, blocker_id)
    if (
        blocker is None
        or blocker.project_id != project_id
        or blocker.assignment_id != assignment_id
    ):
        raise _error(404, "not_found", "blocker not found")
    if blocker.resolved_at is not None:
        raise _error(409, "already_resolved", "the blocker is already resolved")
    assignment = db.execute(
        select(Assignment)
        .where(Assignment.id == assignment_id)
        .with_for_update()
    ).scalar_one_or_none()
    if assignment is None:
        raise _error(404, "not_found", "assignment not found")
    task = db.get(Task, assignment.task_id)
    if task is None or task.project_id != project_id:
        raise _error(404, "not_found", "assignment not found")

    blocker.resolved_at = now
    blocker.resolved_by = actor.id
    blocker.resolution_comment = comment
    assignment.last_activity_at = now
    assignment.version += 1
    if is_claim_active(assignment, now):
        assignment.lease_expires_at = now + _lease_ttl(settings)
    record_audit(
        db,
        action="assignment.blocker.resolved",
        result="allow",
        actor_participant_id=actor.id,
        target_type="assignment",
        target_id=str(assignment.id),
        project_id=project_id,
        request_id=request_id,
        ip=ip,
        details={"blocker_id": str(blocker.id)},
    )
    record_event(
        db,
        aggregate_type="assignment",
        aggregate_id=assignment.id,
        event_type="assignment.blocker.resolved",
        project_id=project_id,
        payload={
            "assignment_id": str(assignment.id),
            "task_id": str(task.id),
            "blocker_id": str(blocker.id),
        },
        now=now,
    )
    db.flush()
    return blocker, assignment, task


def list_blockers(
    db: Session, *, project_id: uuid.UUID, assignment_id: uuid.UUID
) -> list[AssignmentBlocker]:
    assignment = db.get(Assignment, assignment_id)
    if assignment is None:
        raise _error(404, "not_found", "assignment not found")
    task = db.get(Task, assignment.task_id)
    if task is None or task.project_id != project_id:
        raise _error(404, "not_found", "assignment not found")
    return _blockers(db, assignment_id)
