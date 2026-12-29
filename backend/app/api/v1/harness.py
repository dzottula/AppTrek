"""External harness REST L1 and scoped project tokens.

The harness endpoints authenticate only with a project-scoped bearer token
(``ap_...``); cookies are deliberately ignored so a browser session cannot be
silently turned into harness authority. Token issuance and human blocker
resolution stay on the normal session API.
"""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    get_db,
    get_settings,
    require_csrf,
    require_session,
)
from app.api.v1.schemas import (
    BlockerResolveRequest,
    HarnessBlockerRequest,
    HarnessClaimRequest,
    HarnessPreflightRequest,
    HarnessReviewRequest,
    HarnessRenewRequest,
    HarnessSubmissionRequest,
    LeadCommand,
    ProjectTokenCreateRequest,
)
from app.config import Settings
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.models.auth import ApiToken
from app.models.project import Project
from app.services import harness as service
from app.services import project_lead
from app.services import idempotency as idem_service
from app.services import tasks as task_service
from app.services.auth import utcnow
from app.services.membership import (
    active_membership,
    is_project_admin,
)

router = APIRouter()


def _bearer_token(request: Request) -> str:
    authorization = request.headers.get("Authorization", "")
    if not authorization.lower().startswith("bearer "):
        raise DomainError(
            status_code=401,
            reason_code="authentication_required",
            message="a harness bearer token is required",
        )
    raw = authorization[7:].strip()
    if not raw:
        raise DomainError(
            status_code=401,
            reason_code="authentication_required",
            message="a harness bearer token is required",
        )
    return raw


def harness_auth(
    request: Request,
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> service.HarnessPrincipal:
    return service.authenticate(
        db,
        raw_token=_bearer_token(request),
        settings=settings,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


class _Idem:
    __slots__ = ("row", "key", "digest")

    def __init__(self, row, key: str, digest: str) -> None:
        self.row = row
        self.key = key
        self.digest = digest


def _begin_idem(
    db: Session,
    *,
    request: Request,
    actor_id: uuid.UUID,
    key: str | None,
    body,
    settings: Settings,
) -> tuple[_Idem, dict | None]:
    cleaned = (key or "").strip()
    if not cleaned:
        raise DomainError(
            status_code=422,
            reason_code="idempotency_key_required",
            message="the Idempotency-Key header is required",
        )
    digest = idem_service.request_hash(
        method=request.method,
        path=request.url.path,
        body=body.model_dump(mode="json"),
        actor_id=actor_id,
    )
    row, replay = idem_service.begin(
        db,
        key=cleaned,
        digest=digest,
        ttl_hours=settings.idempotency_ttl_hours,
    )
    return _Idem(row, cleaned, digest), replay


def _discard_idem(db: Session, guard: _Idem) -> None:
    db.rollback()
    idem_service.discard(db, key=guard.key, digest=guard.digest)


def _replay(replay: dict) -> JSONResponse:
    return JSONResponse(
        status_code=replay["status"], content=replay["body"]
    )


def _replay_guard(
    db: Session,
    principal: service.HarnessPrincipal,
    replay: dict,
) -> None:
    """Verify the current state before replaying a stored success response.

    A claim/renew/submit that succeeded before a disable or archive must not
    be reported as success again: the executor and the assignment state are
    re-checked first, and a stored assignment version that no longer matches
    the current row is stale.
    """

    payload = replay.get("body") or {}
    info = payload.get("assignment") if isinstance(payload, dict) else None
    if not isinstance(info, dict):
        db.commit()
        return
    assignment_ref = info.get("id")
    if assignment_ref:
        assignment = service.require_replay_executor(
            db,
            principal=principal,
            assignment_id=uuid.UUID(str(assignment_ref)),
            request_id=request_id_var.get(),
            ip=None,
        )
        stored_version = info.get("version")
        if (
            assignment is not None
            and stored_version is not None
            and int(stored_version) != assignment.version
        ):
            raise service._stale_version()
    db.commit()


# --- scoped token management (session API) ---------------------------------


def _session_only(principal: Principal) -> None:
    if principal.auth_kind != "session":
        raise DomainError(
            status_code=403,
            reason_code="session_required",
            message="this action requires an interactive session",
        )


@router.get("/projects/{project_id}/token-options")
def project_token_options(
    project_id: uuid.UUID,
    principal: Principal = Depends(require_session),
    db: Session = Depends(get_db),
) -> dict:
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    if not is_project_admin(db, participant_id=principal.participant_id, project_id=project_id):
        raise DomainError(status_code=403, reason_code="insufficient_role",
                          message="project administrator required")
    return service.token_options(db, project_id)


@router.get("/projects/{project_id}/tokens")
def list_project_tokens(
    project_id: uuid.UUID,
    principal: Principal = Depends(require_session),
    db: Session = Depends(get_db),
) -> dict:
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    if not is_project_admin(
        db,
        participant_id=principal.participant_id,
        project_id=project_id,
    ):
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a project owner or administrator may list tokens",
        )
    tokens = list(
        db.execute(
            select(ApiToken)
            .where(ApiToken.project_id == project_id)
            .order_by(ApiToken.created_at)
        ).scalars()
    )
    return {"tokens": [service.token_dict(token) for token in tokens]}


@router.post("/projects/{project_id}/tokens", status_code=201)
def create_project_token(
    project_id: uuid.UUID,
    body: ProjectTokenCreateRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    _session_only(principal)
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    guard, replay = _begin_idem(
        db,
        request=request,
        actor_id=principal.participant_id,
        key=idempotency_key,
        body=body,
        settings=settings,
    )
    if replay is not None:
        db.commit()
        return _replay(replay)
    try:
        membership = active_membership(
            db,
            participant_id=principal.participant_id,
            scope_kind="project",
            scope_id=project_id,
        )
        if membership is None:
            raise DomainError(
                status_code=403,
                reason_code="not_a_member",
                message="not a project member",
            )
        project = db.get(Project, project_id)
        if project is None:
            raise DomainError(
                status_code=404,
                reason_code="not_found",
                message="project not found",
            )
        token, raw_token = service.create_project_token(
            db,
            project=project,
            issuer=principal.participant,
            membership_role=membership.role,
            name=body.name,
            scopes=body.scopes,
            assignment_id=body.assignment_id,
            document_revision_ids=body.document_revision_ids,
            repository_fingerprint=body.repository_fingerprint,
            github_transport=getattr(request.app.state, "github_transport", None),
            expires_in_days=body.expires_in_days,
            now=utcnow(),
            settings=settings,
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        # The raw token is returned once and never persisted. The idempotency
        # row keeps only metadata, so a replay cannot leak the secret.
        stored = {"token": service.token_dict(token)}
        idem_service.store_response(
            db, guard.row, status=201, body=stored
        )
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return {**stored, "raw_token": raw_token}


@router.delete("/projects/{project_id}/tokens/{token_id}")
def revoke_project_token(
    project_id: uuid.UUID,
    token_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    _session_only(principal)
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    if not is_project_admin(
        db,
        participant_id=principal.participant_id,
        project_id=project_id,
    ):
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a project owner or administrator may revoke tokens",
        )
    token = service.revoke_project_token(
        db,
        project_id=project_id,
        token_id=token_id,
        actor=principal.participant,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"token": service.token_dict(token)}


# --- human blocker resolution (session API) --------------------------------


@router.get("/projects/{project_id}/assignments/{assignment_id}/blockers")
def list_assignment_blockers(
    project_id: uuid.UUID,
    assignment_id: uuid.UUID,
    principal: Principal = Depends(require_session),
    db: Session = Depends(get_db),
) -> dict:
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    blockers = service.list_blockers(
        db, project_id=project_id, assignment_id=assignment_id
    )
    return {"blockers": [service.blocker_dict(b) for b in blockers]}


@router.post(
    "/projects/{project_id}/assignments/{assignment_id}"
    "/blockers/{blocker_id}/resolve"
)
def resolve_assignment_blocker(
    project_id: uuid.UUID,
    assignment_id: uuid.UUID,
    blocker_id: uuid.UUID,
    body: BlockerResolveRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    _session_only(principal)
    task_service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    if not is_project_admin(
        db,
        participant_id=principal.participant_id,
        project_id=project_id,
    ):
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a project owner or administrator may resolve blockers",
        )
    blocker, assignment, task = service.resolve_blocker(
        db,
        project_id=project_id,
        assignment_id=assignment_id,
        blocker_id=blocker_id,
        actor=principal.participant,
        comment=body.comment,
        now=utcnow(),
        settings=settings,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {
        "blocker": service.blocker_dict(blocker),
        "assignment": service.assignment_summary(
            db, assignment, task, utcnow()
        ),
    }


# --- harness endpoints ------------------------------------------------------


@router.get("/harness/lead")
def lead_context(task_id: uuid.UUID | None = None,
                 principal: service.HarnessPrincipal = Depends(harness_auth),
                 db: Session = Depends(get_db)) -> dict:
    actor = project_lead.authorize(db, principal, utcnow())
    result = project_lead.context(db, actor, principal.project_id, task_id)
    db.commit()
    return result


@router.post("/harness/lead/commands")
def lead_command(body: LeadCommand, request: Request,
                 idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
                 principal: service.HarnessPrincipal = Depends(harness_auth),
                 db: Session = Depends(get_db), settings: Settings = Depends(get_settings)):
    actor = project_lead.authorize(db, principal, utcnow())
    if body.project_id != principal.project_id:
        project_lead.deny("token_scope_mismatch")
    guard, replay = _begin_idem(db, request=request, actor_id=principal.token.id,
                                key=idempotency_key, body=body, settings=settings)
    if replay is not None:
        _replay_guard(db, principal, replay)
        return _replay(replay)
    try:
        result = project_lead.command(db, principal.token, actor, body, utcnow(),
                                      request_id_var.get(), client_ip(request))
        idem_service.store_response(db, guard.row, status=200, body=result)
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return result


@router.get("/harness/coordination")
def coordination(after: int = 0, principal: service.HarnessPrincipal = Depends(harness_auth),
                 db: Session = Depends(get_db)) -> dict:
    page = service.coordination_page(db, principal, after)
    db.commit()
    return page


@router.get("/harness/assignments")
def list_assignments(
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
) -> dict:
    now = utcnow()
    rows = service.list_assignments(
        db,
        principal=principal,
        now=now,
        request_id=request_id_var.get(),
        ip=None,
    )
    db.commit()
    return {
        "assignments": [
            service.assignment_summary(db, assignment, task, now)
            for assignment, task in rows
        ]
    }


@router.get("/harness/assignments/{assignment_id}")
def get_assignment(
    assignment_id: uuid.UUID,
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    now = utcnow()
    assignment, task = service.get_assignment(
        db,
        principal=principal,
        assignment_id=assignment_id,
        now=now,
        request_id=request_id_var.get(),
        ip=None,
    )
    payload = service.assignment_detail(
        db,
        principal=principal, assignment=assignment, task=task, now=now, settings=settings
    )
    db.commit()
    return {"assignment": payload}


@router.post("/harness/assignments/{assignment_id}/preflight")
def finish_preflight(
    assignment_id: uuid.UUID,
    body: HarnessPreflightRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    return _lease_change(service.finish_preflight, assignment_id, body, request,
                         idempotency_key, principal, db, settings, report=body)


@router.post("/harness/assignments/{assignment_id}/renew")
def renew_assignment(
    assignment_id: uuid.UUID,
    body: HarnessRenewRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    request_body = body if body.work_started else HarnessClaimRequest(version=body.version)
    return _lease_change(service.renew_assignment, assignment_id, request_body, request,
                         idempotency_key, principal, db, settings, work_started=body.work_started)


@router.post("/harness/assignments/{assignment_id}/claim")
def claim_assignment(
    assignment_id: uuid.UUID,
    body: HarnessClaimRequest,
    request: Request,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    return _lease_change(service.claim_assignment, assignment_id, body, request,
                         idempotency_key, principal, db, settings)


def _lease_change(operation, assignment_id, body, request, idempotency_key,
                  principal, db, settings, **extra):
    guard, replay = _begin_idem(
        db,
        request=request,
        actor_id=principal.token.id,
        key=idempotency_key,
        body=body,
        settings=settings,
    )
    if replay is not None:
        _replay_guard(db, principal, replay)
        return _replay(replay)
    now = utcnow()
    try:
        assignment, task = operation(
            db, **extra,
            principal=principal,
            assignment_id=assignment_id,
            expected_version=body.version,
            now=now,
            settings=settings,
            request_id=request_id_var.get(),
            ip=None,
        )
        payload = {
            "assignment": service.assignment_summary(
                db, assignment, task, now
            )
        }
        idem_service.store_response(
            db, guard.row, status=200, body=payload
        )
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return payload


@router.post(
    "/harness/assignments/{assignment_id}/submissions", status_code=201
)
def submit_assignment(
    assignment_id: uuid.UUID,
    body: HarnessSubmissionRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    guard, replay = _begin_idem(
        db,
        request=request,
        actor_id=principal.token.id,
        key=idempotency_key,
        body=body,
        settings=settings,
    )
    if replay is not None:
        _replay_guard(db, principal, replay)
        return _replay(replay)
    now = utcnow()
    try:
        submission, assignment, task = service.submit_assignment(
            db,
            principal=principal,
            assignment_id=assignment_id,
            body=body,
            now=now,
            settings=settings,
            request_id=request_id_var.get(),
            ip=None,
        )
        payload = {
            "submission": service.submission_dict(submission),
            "assignment": service.assignment_summary(
                db, assignment, task, now
            ),
        }
        idem_service.store_response(
            db, guard.row, status=201, body=payload
        )
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return payload


@router.post(
    "/harness/assignments/{assignment_id}/blockers", status_code=201
)
def create_blocker(
    assignment_id: uuid.UUID,
    body: HarnessBlockerRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    guard, replay = _begin_idem(
        db,
        request=request,
        actor_id=principal.token.id,
        key=idempotency_key,
        body=body,
        settings=settings,
    )
    if replay is not None:
        _replay_guard(db, principal, replay)
        return _replay(replay)
    now = utcnow()
    try:
        blocker, assignment, task = service.create_blocker(
            db,
            principal=principal,
            assignment_id=assignment_id,
            body=body,
            now=now,
            settings=settings,
            request_id=request_id_var.get(),
            ip=None,
        )
        payload = {
            "blocker": service.blocker_dict(blocker),
            "assignment": service.assignment_summary(
                db, assignment, task, now
            ),
        }
        idem_service.store_response(
            db, guard.row, status=201, body=payload
        )
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return payload


@router.post("/harness/submissions/{submission_id}/review")
def request_review(
    submission_id: uuid.UUID,
    body: HarnessReviewRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    guard, replay = _begin_idem(
        db,
        request=request,
        actor_id=principal.token.id,
        key=idempotency_key,
        body=body,
        settings=settings,
    )
    if replay is not None:
        _replay_guard(db, principal, replay)
        return _replay(replay)
    now = utcnow()
    try:
        submission, assignment, task = service.request_review(
            db,
            principal=principal,
            submission_id=submission_id,
            expected_version=body.version,
            now=now,
            settings=settings,
            request_id=request_id_var.get(),
            ip=None,
        )
        payload = {
            "submission": service.submission_dict(submission),
            "task": {
                "id": str(task.id),
                "state": task.state,
                "version": task.version,
            },
            "assignment": service.assignment_summary(
                db, assignment, task, now
            ),
        }
        idem_service.store_response(
            db, guard.row, status=200, body=payload
        )
        db.commit()
    except Exception:
        _discard_idem(db, guard)
        raise
    return payload


@router.get("/harness/assignments/{assignment_id}/status")
def assignment_status(
    assignment_id: uuid.UUID,
    principal: service.HarnessPrincipal = Depends(harness_auth),
    db: Session = Depends(get_db),
) -> dict:
    payload = service.assignment_status(
        db,
        principal=principal,
        assignment_id=assignment_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=None,
    )
    db.commit()
    return payload
