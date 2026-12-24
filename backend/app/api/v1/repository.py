"""Verified GitHub adapter API (ТЗ-03 stage 3).

Routes cover the per-project repository binding, an explicit access test, a
read-only fact verification endpoint and the publication confirmation. The API
never trusts a reported merge: ``POST /tasks/{id}/publication`` refuses to
record anything unless the adapter fetched a matching fact from GitHub (or the
actor explicitly opts into ``manual``).
"""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    get_settings,
    require_csrf,
)
from app.api.v1.schemas import (
    GitVerifyRequest,
    PublicationCreateRequest,
    PublicationRecheckRequest,
    RepositoryUpsertRequest,
)
from app.api.v1.serializers import publication_dict, repository_dict
from app.config import Settings
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.models.repository import Publication, RepositoryBinding
from app.models.task import Task
from app.models.work import Run, Submission
from app.security.crypto import encrypt_secret
from app.services import github, publications
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.policy.engine import ADMIN_ROLES, READ_ROLES
from app.services.membership import active_membership

router = APIRouter()


def _require_project_access(
    db: Session,
    principal: Principal,
    project_id: uuid.UUID,
    *,
    write: bool,
) -> None:
    membership = active_membership(
        db,
        participant_id=principal.participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    if write:
        allowed = membership is not None and membership.role in ADMIN_ROLES
    else:
        allowed = membership is not None and membership.role in READ_ROLES
    if membership is None:
        if write:
            record_audit(
                db,
                action="project.repository",
                result="deny",
                actor_participant_id=principal.participant_id,
                project_id=project_id,
                reason="access_denied",
                request_id=request_id_var.get(),
            )
            db.commit()
        raise DomainError(
            status_code=404, reason_code="not_found", message="project not found"
        )
    if not allowed:
        record_audit(
            db,
            action="project.repository",
            result="deny",
            actor_participant_id=principal.participant_id,
            project_id=project_id,
            reason="access_denied",
            request_id=request_id_var.get(),
        )
        db.commit()
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only an owner or admin may configure the repository",
        )


def _binding_for(
    db: Session, project_id: uuid.UUID
) -> RepositoryBinding | None:
    return db.execute(
        select(RepositoryBinding).where(
            RepositoryBinding.project_id == project_id
        )
    ).scalar_one_or_none()


def _require_binding(db: Session, project_id: uuid.UUID) -> RepositoryBinding:
    binding = _binding_for(db, project_id)
    if binding is None or not binding.is_enabled:
        raise DomainError(
            status_code=409,
            reason_code="repository_not_bound",
            message="no enabled repository binding for this project",
        )
    return binding


def _task_for(db: Session, task_id: uuid.UUID) -> Task:
    task = db.get(Task, task_id)
    if task is None:
        raise DomainError(
            status_code=404, reason_code="not_found", message="task not found"
        )
    return task


@router.get("/projects/{project_id}/repository")
def get_repository(
    project_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "projects:read")
    _require_project_access(db, principal, project_id, write=False)
    return {"repository": repository_dict(_binding_for(db, project_id))}


@router.put("/projects/{project_id}/repository")
def upsert_repository(
    project_id: uuid.UUID,
    body: RepositoryUpsertRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "projects:write")
    _require_project_access(db, principal, project_id, write=True)

    binding = db.scalar(select(RepositoryBinding).where(
        RepositoryBinding.project_id == project_id).with_for_update())
    requested_url = body.api_base_url or settings.github_default_api_base_url
    api_base_url = github.validate_github_base_url(requested_url, settings)

    if binding is not None:
        if body.token is not None and not body.replace_token:
            raise DomainError(status_code=422, reason_code="token_confirmation_required",
                              message="Confirm token replacement first")
        if binding.token_encrypted and body.token is None and (
            binding.api_base_url != api_base_url or binding.owner != body.owner or binding.name != body.name
        ):
            raise DomainError(status_code=422, reason_code="repository_token_required",
                              message="A change of repository requires a new token or explicit removal")
    if binding is None:
        binding = RepositoryBinding(
            id=uuid.uuid4(),
            project_id=project_id,
            provider="github",
            owner=body.owner,
            name=body.name,
            base_branch=body.base_branch,
            api_base_url=api_base_url,
            is_enabled=body.is_enabled,
            created_by=principal.participant_id,
        )
        db.add(binding)
    else:
        binding.owner = body.owner
        binding.name = body.name
        binding.base_branch = body.base_branch
        binding.api_base_url = api_base_url
        binding.is_enabled = body.is_enabled

    if body.token is not None:
        if body.token == "":
            binding.token_encrypted = None
        else:
            binding.token_encrypted = encrypt_secret(
                settings.app_secret_key, body.token
            )

    record_audit(
        db,
        action="repository.upsert",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="project",
        target_id=str(project_id),
        project_id=project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={
            "owner": binding.owner,
            "name": binding.name,
            "base_branch": binding.base_branch,
            "api_base_url": binding.api_base_url,
            "token_changed": body.token is not None,
        },
    )
    db.commit()
    db.refresh(binding)
    return {"repository": repository_dict(binding)}


@router.post("/projects/{project_id}/repository/test")
def test_repository(
    project_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "projects:write")
    _require_project_access(db, principal, project_id, write=True)
    binding = _require_binding(db, project_id)
    result = github.test_access(
        db,
        binding,
        settings=settings,
        transport=getattr(request.app.state, "github_transport", None),
    )
    db.commit()
    return result


@router.post("/projects/{project_id}/git/verify")
def verify_git(
    project_id: uuid.UUID,
    body: GitVerifyRequest,
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "projects:read")
    _require_project_access(db, principal, project_id, write=False)
    binding = _require_binding(db, project_id)
    transport = getattr(request.app.state, "github_transport", None)

    sha = body.sha or body.branch or binding.base_branch
    base_branch = body.base_branch or binding.base_branch

    commit = github.fetch_commit(
        db, binding, sha, settings=settings, transport=transport
    )
    comparison = github.compare(
        db,
        binding,
        sha,
        base_branch,
        settings=settings,
        transport=transport,
    )
    check_result = github.checks(
        db, binding, sha, settings=settings, transport=transport
    )
    protection = github.branch_protection(
        db, binding, base_branch, settings=settings, transport=transport
    )
    db.commit()

    contained = comparison.get("status") in ("ahead", "identical")
    rebase_required = comparison.get("status") == "diverged"
    base_drift = contained and int(comparison.get("ahead_by") or 0) > 0
    weak_protection = bool(protection.get("weak_protection", True))
    checks_state = check_result.get("state")
    # A merge may only be automated when the branch is protected *and* the CI
    # verdict is genuinely green. A pending/unknown/absent verdict (or the
    # Actions fallback with no runs) keeps the manual merge requirement; it
    # never silently passes.
    manual_merge_required = bool(weak_protection) or checks_state not in (
        "passed",
        "success",
    )
    ok = bool(commit.get("ok") and comparison.get("ok"))
    error_code = (
        commit.get("error_code")
        or comparison.get("error_code")
        or (None if ok else "github_unreachable")
    )
    return {
        "ok": ok,
        "error_code": error_code,
        "verify": {
            "ok": ok,
            "error_code": error_code,
            "contained_in_base": contained,
            "rebase_required": rebase_required,
            "base_drift": base_drift,
        },
        "commit": commit,
        "compare": comparison,
        "checks": check_result,
        "protection": protection,
        "sha": sha,
        "base_branch": base_branch,
        "manual_merge_required": manual_merge_required,
    }


@router.post("/tasks/{task_id}/submissions/{submission_id}/comparison")
def compare_submission(
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:read")
    enforce_scope(principal, "projects:read")
    task = _task_for(db, task_id)
    _require_project_access(db, principal, task.project_id, write=False)
    submission = db.get(Submission, submission_id)
    if submission is None or submission.task_id != task.id:
        raise DomainError(status_code=404, reason_code="not_found", message="submission not found")
    binding = _require_binding(db, task.project_id)
    result = github.review_comparison(
        db, binding, submission, settings=settings,
        transport=getattr(request.app.state, "github_transport", None),
    )
    record_audit(
        db, action="submission.compare", result="allow",
        actor_participant_id=principal.participant_id, project_id=task.project_id,
        target_type="submission", target_id=str(submission.id),
        request_id=request_id_var.get(),
        details={"base_sha": result["base_sha"], "head_sha": result["head_sha"]},
    )
    db.commit()
    return result


@router.get("/tasks/{task_id}/publication")
def get_publication(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    task = _task_for(db, task_id)
    _require_project_access(db, principal, task.project_id, write=False)
    publication = github.latest_publication(db, task_id=task.id)
    return {"publication": publication_dict(publication, db)}


@router.post("/tasks/{task_id}/publication", status_code=201)
def confirm_publication(
    task_id: uuid.UUID,
    body: PublicationCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:write")
    task = _task_for(db, task_id)
    _require_project_access(db, principal, task.project_id, write=True)
    binding = _require_binding(db, task.project_id)

    merged_sha = body.merged_sha.strip()
    existing = github.find_publication(
        db, task_id=task.id, merged_sha=merged_sha
    )
    # A confirmed publication is final; a pending one may still be upgraded by
    # this request (manual) or by the poller.
    if existing is not None and existing.state == "confirmed":
        return {"publication": publication_dict(existing, db), "created": False}

    submission = github.latest_submission(db, task_id=task.id)
    assignment_id = None
    if submission is not None:
        assignment_id = db.execute(
            select(Run.assignment_id).where(Run.id == submission.run_id)
        ).scalar_one_or_none()
    if submission:
        github.require_same_repository(binding, submission.repository_snapshot)
    reviewed = github.submission_head_sha(submission) or merged_sha
    payload = submission.payload if submission is not None else {}
    raw_files = payload.get("files") if isinstance(payload, dict) else []
    task_files = (
        [item for item in raw_files if isinstance(item, str)]
        if isinstance(raw_files, list)
        else []
    )
    now = utcnow()
    deadline = now + timedelta(
        seconds=settings.publication_poll_deadline_seconds
    )
    branch = body.branch or f"task/{task.number}"
    transport = getattr(request.app.state, "github_transport", None)
    warning = None
    reason_code = None
    created = False
    manual_proof = (
        {
            "kind": None,
            "reviewed_head_sha": reviewed,
            "merged_sha": merged_sha,
            "task_files": sorted(set(task_files)),
            "pr_number": body.pr_number,
        }
        if body.manual
        else None
    )

    if body.manual:
        # A manual claim records the report without pretending it was verified:
        # the row stays unconfirmed and only the poller can confirm it.
        method = "manual_claim"
        checks_state = "unknown"
        warning = "manual_claim"
        reason_code = "publication_unverified"
        if existing is not None:
            publication = existing
            publication.submission_id = (
                submission.id if submission is not None else None
            )
            publication.assignment_id = assignment_id
            publication.spec_revision_id = (
                submission.spec_revision_id if submission is not None else None
            )
            publication.state = "claimed"
            publication.method = method
            publication.head_sha = reviewed
            publication.reviewed_head_sha = reviewed
            publication.branch = branch
            publication.base_branch = binding.base_branch
            publication.repo_full_name = f"{binding.owner}/{binding.name}"
            publication.base_branch_snapshot = binding.base_branch
            publication.base_sha_at_create = None
            publication.base_sha_at_confirm = None
            publication.ancestry_proof = manual_proof
            publication.checks_state = checks_state
            publication.confirmed_at = None
            publication.confirmed_by = principal.participant_id
            publication.reason = body.reason
            publication.deadline_at = deadline
            publication.reconcile_error = None
            publication.reconcile_attempts = 0
            publication.last_reconcile_at = None
            db.flush()
        else:
            publication = publications.create_pending_publication(
                db,
                task=task,
                binding=binding,
                submission=submission,
                assignment_id=assignment_id,
                merged_sha=merged_sha,
                reviewed_head_sha=reviewed,
                branch=branch,
                actor_id=principal.participant_id,
                now=now,
                ancestry_proof=manual_proof,
                deadline_at=deadline,
                reason=body.reason,
                method=method,
                checks_state=checks_state,
                state="claimed",
            )
            created = True
    else:
        base_at_create = github.base_sha(
            db,
            binding,
            settings=settings,
            transport=transport,
        )
        resolved = github.resolve_publication(
            db,
            binding,
            task,
            merged_sha,
            settings=settings,
            transport=transport,
            reviewed_head_sha=reviewed,
            base_sha_at_create=base_at_create,
            task_files=task_files,
            pr_number=body.pr_number,
        )
        proof = resolved.get("ancestry_proof")
        if existing is not None:
            existing.submission_id = (
                submission.id if submission is not None else None
            )
            existing.assignment_id = assignment_id
            existing.spec_revision_id = (
                submission.spec_revision_id if submission is not None else None
            )
            existing.head_sha = reviewed
            existing.reviewed_head_sha = reviewed
            existing.branch = branch
            existing.base_branch = binding.base_branch
            existing.repo_full_name = f"{binding.owner}/{binding.name}"
            existing.base_branch_snapshot = binding.base_branch
            existing.base_sha_at_create = base_at_create
            existing.ancestry_proof = proof
            existing.deadline_at = deadline
            existing.reason = None
            existing.confirmed_by = principal.participant_id
        if resolved["status"] == "confirmed":
            method = "github_confirmed"
            checks_state = resolved["checks_state"]
            warning = resolved["warning"]
            if existing is not None:
                publication = publications.mark_confirmed(
                    db,
                    existing,
                    method=method,
                    checks_state=checks_state,
                    now=now,
                    ancestry_proof=proof,
                    base_sha_at_confirm=resolved.get("base_sha_at_confirm"),
                )
            else:
                publication = github.create_publication(
                    db,
                    task=task,
                    binding=binding,
                    submission=submission,
                    assignment_id=assignment_id,
                    merged_sha=merged_sha,
                    reviewed_head_sha=reviewed,
                    branch=branch,
                    method=method,
                    checks_state=checks_state,
                    actor_id=principal.participant_id,
                    now=now,
                    state="confirmed",
                    base_sha_at_create=base_at_create,
                    base_sha_at_confirm=resolved.get(
                        "base_sha_at_confirm"
                    ),
                    ancestry_proof=proof,
                    deadline_at=deadline,
                )
                publications.record_confirmed_event(db, publication)
                created = True
        elif body.await_merge:
            # Store the reported merge and let the worker verify it later; the
            # API never polls GitHub in the UI request beyond this one look.
            method = "github_confirmed"
            reason_code = resolved["reason_code"]
            if existing is not None:
                publication = existing
                publication.state = "pending"
                publication.checks_state = resolved["checks_state"]
                publication.reconcile_error = None
                publication.reconcile_attempts = 0
                publication.last_reconcile_at = None
                db.flush()
            else:
                publication = publications.create_pending_publication(
                    db,
                    task=task,
                    binding=binding,
                    submission=submission,
                    assignment_id=assignment_id,
                    merged_sha=merged_sha,
                    reviewed_head_sha=reviewed,
                    branch=branch,
                    actor_id=principal.participant_id,
                    now=now,
                    base_sha_at_create=base_at_create,
                    ancestry_proof=proof,
                    deadline_at=deadline,
                )
                created = True
            checks_state = publication.checks_state
            warning = resolved["reason_code"]
        else:
            # Persist the facts even when the publication is refused so the
            # audit trail survives the 409.
            db.commit()
            raise DomainError(
                status_code=409,
                reason_code=resolved["reason_code"]
                or "publication_not_observed",
                message="the merge could not be confirmed at GitHub",
                reasons=[
                    {
                        "check": "publication",
                        "decision": "deny",
                        "reason_code": resolved["reason_code"],
                        "message": (
                            "merged_sha is not contained in the base branch"
                        ),
                    }
                ],
            )

    record_audit(
        db,
        action="publication.confirm",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="task",
        target_id=str(task.id),
        project_id=task.project_id,
        reason=body.reason,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={
            "merged_sha": merged_sha,
            "reviewed_head_sha": reviewed,
            "branch": branch,
            "method": method,
            "checks_state": checks_state,
            "manual": body.manual,
            "state": publication.state,
            "await_merge": body.await_merge,
        },
    )
    db.commit()
    db.refresh(publication)
    return {
        "publication": publication_dict(publication, db),
        "created": created,
        "warning": warning,
        "reason_code": reason_code
        if reason_code is not None
        else (
            publication.reason
            if publication.state in ("needs_attention", "reconcile_failed")
            else None
        ),
    }


@router.post("/tasks/{task_id}/publication/recheck")
def recheck_publication(
    task_id: uuid.UUID,
    body: PublicationRecheckRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:write")
    task = _task_for(db, task_id)
    _require_project_access(db, principal, task.project_id, write=True)
    publication = github.latest_publication(db, task_id=task.id)
    if publication is None:
        raise DomainError(
            status_code=404,
            reason_code="publication_not_found",
            message="the task has no publication to re-check",
        )

    now = utcnow()
    publication.deadline_at = now + timedelta(
        seconds=settings.publication_poll_deadline_seconds
    )
    publication.reconcile_attempts = 0
    publication.reconcile_error = None
    publication.last_reconcile_at = None
    publication.reason = None
    if publication.state in ("needs_attention", "reconcile_failed"):
        publication.state = (
            "claimed" if publication.method == "manual_claim" else "pending"
        )
    db.flush()
    publications._reconcile_one(
        db, publication, settings=settings, now=now
    )
    record_audit(
        db,
        action="publication.recheck",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="task",
        target_id=str(task.id),
        project_id=task.project_id,
        reason=body.reason,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={
            "publication_id": str(publication.id),
            "state": publication.state,
        },
    )
    db.commit()
    db.refresh(publication)
    return {"publication": publication_dict(publication, db)}
