"""Kanban task API: lifecycle commands, specs and work artefacts."""

import uuid

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    get_settings,
    require_csrf,
)
from app.api.v1.management_chat import session_actor
from app.api.v1.schemas import (
    ApprovalCreateRequest,
    EvidenceCreateRequest,
    EvidenceResolveRequest,
    ResultAcceptanceRequest,
    ReviewCreateRequest,
    ReviewResolveRequest,
    SpecDecisionRequest,
    SpecRevisionCreateRequest,
    SubmissionCreateRequest,
    TaskCommandRequest,
    TaskCreateRequest,
    TaskPatchRequest,
    TaskProfileRequest,
)
from app.api.v1.serializers import (
    approval_dict,
    evidence_dict,
    review_dict,
    review_resolution_dict,
    spec_revision_dict,
    submission_dict,
    task_dict,
    task_event_dict,
)
from app.config import Settings
from app.core.logging import request_id_var
from app.core.errors import DomainError
from app.models.work import Review, SpecRevision, Submission
from app.services import result_acceptance, result_review, tasks as service
from app.services.auth import utcnow
from app.services.context import review_markdown
from app.services.specs import visible_management_origin

router = APIRouter()


def _result_task(db, principal, task_id):
    task, _ = service.get_task_for_actor(db, actor=principal.participant, task_id=task_id)
    if principal.token is not None and principal.token.project_id not in (None, task.project_id):
        raise DomainError(status_code=404, reason_code="not_found", message="task not found")
    return task


@router.post("/projects/{project_id}/tasks", status_code=201)
def create_task(
    project_id: uuid.UUID,
    body: TaskCreateRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:write")
    service.require_project_access(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    empty_structure = {
        field for field in ("direction_id", "parent_task_id", "linked_task_id", "link_kind")
        if getattr(body, field) is None
    }
    if not body.spec_workflow:
        empty_structure.add("spec_workflow")
    guard, replay = idem.begin(
        db,
        principal=principal,
        request=request,
        key=idempotency_key,
        body=body.model_dump(mode="json", exclude=empty_structure),
        ttl_hours=settings.idempotency_ttl_hours,
    )
    if replay is not None:
        db.commit()
        return JSONResponse(
            status_code=replay["status"], content=replay["body"]
        )
    try:
        task = service.create_task(
            db,
            actor=principal.participant,
            project_id=project_id,
            title=body.title,
            complexity=body.complexity,
            priority=body.priority,
            acceptance_criteria=body.acceptance_criteria,
            team=body.team,
            description=body.description,
            risk=body.risk,
            autonomy=body.autonomy,
            formality=body.formality,
            direction_id=body.direction_id,
            parent_task_id=body.parent_task_id,
            linked_task_id=body.linked_task_id,
            link_kind=body.link_kind,
            spec_workflow=body.spec_workflow,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        payload = {"task": task_dict(task)}
        idem.store(db, guard, status=201, body=payload)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.get("/projects/{project_id}/tasks")
def list_tasks(
    project_id: uuid.UUID,
    state: str | None = Query(default=None),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    tasks = service.list_tasks(
        db, actor=principal.participant, project_id=project_id, state=state
    )
    return {"tasks": [task_dict(t) for t in tasks]}


@router.get("/tasks/{task_id}")
def get_task(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    task, _membership = service.get_task_for_actor(
        db, actor=principal.participant, task_id=task_id
    )
    return {"task": task_dict(task)}


@router.patch("/tasks/{task_id}")
def patch_task(
    task_id: uuid.UUID,
    body: TaskPatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    changes = body.model_dump(
        exclude={"expected_version"}, exclude_none=True
    )
    task = service.patch_task(
        db,
        actor=principal.participant,
        task_id=task_id,
        expected_version=body.expected_version,
        changes=changes,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"task": task_dict(task)}


@router.post("/tasks/{task_id}/profile")
def change_profile(
    task_id: uuid.UUID,
    body: TaskProfileRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    changes = body.model_dump(
        exclude={"expected_version", "reason"}, exclude_none=True
    )
    task = service.change_profile(
        db,
        actor=principal.participant,
        task_id=task_id,
        expected_version=body.expected_version,
        changes=changes,
        reason=body.reason,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"task": task_dict(task)}


@router.post("/tasks/{task_id}/commands")
def run_command(
    task_id: uuid.UUID,
    body: TaskCommandRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:write")
    guard, replay = idem.begin(
        db,
        principal=principal,
        request=request,
        key=idempotency_key,
        body=body,
        ttl_hours=settings.idempotency_ttl_hours,
    )
    if replay is not None:
        db.commit()
        return JSONResponse(
            status_code=replay["status"], content=replay["body"]
        )
    try:
        task = service.run_command(
            db,
            actor=principal.participant,
            task_id=task_id,
            command=body.command,
            expected_version=body.expected_version,
            assignee_participant_id=body.assignee_participant_id,
            reason=body.reason,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        payload = {"task": task_dict(task)}
        idem.store(db, guard, status=200, body=payload)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.get("/tasks/{task_id}/spec-revisions")
def list_spec_revisions(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    task, membership = service.get_task_for_actor(db, actor=principal.participant, task_id=task_id)
    revisions = service.list_spec_revisions(
        db, actor=principal.participant, task_id=task_id
    )
    rows = []
    for revision in revisions:
        row = spec_revision_dict(revision)
        if membership.role != "viewer" and principal.auth_kind == "session":
            origin = visible_management_origin(db, task.project_id, principal.participant_id,
                                               revision.management_origin)
            if origin is not None:
                row["origin"] = origin
        rows.append(row)
    return {"spec_revisions": rows,
            "working_spec_revision_id": str(task.working_spec_revision_id) if task.working_spec_revision_id else None,
            "approved_spec_revision_id": str(task.approved_spec_revision_id) if task.approved_spec_revision_id else None,
            "spec_state": task.spec_state}


@router.post("/tasks/{task_id}/spec-revisions", status_code=201)
def create_spec_revision(
    task_id: uuid.UUID,
    body: SpecRevisionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    revision = service.create_spec_revision(
        db,
        actor=principal.participant,
        task_id=task_id,
        body=body.body,
        expected_version=body.expected_version,
        criteria=(
            [item.model_dump() for item in body.criteria]
            if body.criteria is not None
            else None
        ),
        use_spec_workflow=body.use_spec_workflow,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"spec_revision": spec_revision_dict(revision)}


@router.post("/tasks/{task_id}/spec-revisions/{revision_id}/decision")
def decide_spec_revision(
    task_id: uuid.UUID, revision_id: uuid.UUID, body: SpecDecisionRequest, request: Request,
    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
) -> dict:
    session_actor(principal)
    enforce_scope(principal, "tasks:write")
    task = service.decide_spec_revision(
        db, actor=principal.participant, task_id=task_id, revision_id=revision_id,
        expected_version=body.expected_version, decision=body.decision, reason=body.reason,
        now=utcnow(), request_id=request_id_var.get(), ip=client_ip(request),
    )
    db.commit()
    return {"task": task_dict(task)}


@router.post("/tasks/{task_id}/submissions", status_code=201)
def create_submission(
    task_id: uuid.UUID,
    body: SubmissionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    submission = service.create_submission(
        db,
        actor=principal.participant,
        task_id=task_id,
        summary=body.summary,
        payload=body.payload,
        on_behalf_of=body.on_behalf_of,
        spec_revision_id=body.spec_revision_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"submission": submission_dict(submission)}


@router.get("/tasks/{task_id}/submissions")
def list_submissions(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    task = _result_task(db, principal, task_id)
    submissions = service.list_submissions(
        db, actor=principal.participant, task_id=task_id
    )
    evidence = service.evidence_by_submission(db, task_id=task_id, submissions=submissions)
    reviews = {item.id: [] for item in submissions}
    for review in db.scalars(select(Review).where(Review.submission_id.in_(reviews)).order_by(
        Review.created_at, Review.id,
    )):
        reviews[review.submission_id].append(review_dict(review))
    decisions = {}
    for decision in db.scalars(result_acceptance.history(db, task_id)):
        decisions.setdefault(decision.subject_snapshot["submission_id"], []).append(approval_dict(decision, utc=True))
    routed = result_review.history(db, task, [s.id for s in submissions])
    return {"submissions": [
        {**submission_dict(s), "evidence": [evidence_dict(e) for e in evidence[s.id]],
         "reviews": reviews[s.id], "acceptance": decisions.get(str(s.id), []),
         "assigned_reviewer_id": routed.get((str(s.id), "assign_reviewer")),
         "rework": routed.get((str(s.id), "request_revision"))}
        for s in submissions
    ]}


@router.post("/tasks/{task_id}/reviews", status_code=201)
def create_review(
    task_id: uuid.UUID,
    body: ReviewCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    _result_task(db, principal, task_id)
    review = service.create_review(
        db,
        actor=principal.participant,
        task_id=task_id,
        submission_id=body.submission_id,
        verdict=body.verdict,
        comment=body.comment,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"review": review_dict(review)}


@router.get("/tasks/{task_id}/result-acceptance")
def read_result_acceptance(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    _result_task(db, principal, task_id)
    return {"decisions": [approval_dict(row, utc=True) for row in db.scalars(result_acceptance.history(db, task_id))]}


@router.post("/tasks/{task_id}/result-acceptance")
def accept_result(
    task_id: uuid.UUID,
    body: ResultAcceptanceRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    session_actor(principal)
    result = result_acceptance.accept(
        db, actor=principal.participant, task_id=task_id, now=utcnow(),
        request_id=request_id_var.get(), ip=client_ip(request), **body.model_dump(),
    )
    db.commit()
    return {"decision": approval_dict(result, utc=True)}


@router.get("/tasks/{task_id}/submissions/{submission_id}/review-package")
def read_review_package(
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    task = _result_task(db, principal, task_id)
    submission = db.get(Submission, submission_id)
    if submission is None or submission.task_id != task.id:
        raise DomainError(status_code=404, reason_code="not_found", message="submission not found")
    spec = db.get(SpecRevision, submission.spec_revision_id)
    return {"markdown": review_markdown(db, task, spec, submission)}


@router.post(
    "/tasks/{task_id}/reviews/{review_id}/resolve", status_code=201
)
def resolve_review(
    task_id: uuid.UUID,
    review_id: uuid.UUID,
    body: ReviewResolveRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    resolution = service.resolve_review(
        db,
        actor=principal.participant,
        task_id=task_id,
        review_id=review_id,
        comment=body.comment,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"review_resolution": review_resolution_dict(resolution)}


@router.post("/tasks/{task_id}/approvals", status_code=201)
def create_approval(
    task_id: uuid.UUID,
    body: ApprovalCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    approval = service.create_approval(
        db,
        actor=principal.participant,
        task_id=task_id,
        kind=body.kind,
        decision=body.decision,
        comment=body.comment,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"approval": approval_dict(approval)}


@router.post("/tasks/{task_id}/submissions/{submission_id}/ci-evidence", status_code=201)
def verify_ci_evidence(
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    request: Request,
    criterion: str = Query(min_length=1, max_length=64),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "tasks:write")
    enforce_scope(principal, "projects:read")
    evidence = service.create_evidence(
        db, actor=principal.participant, task_id=task_id, submission_id=submission_id,
        criterion=criterion, kind="ci", uri_or_text="", hash_value=None,
        verify_ci_settings=settings, github_transport=getattr(request.app.state, "github_transport", None),
        now=utcnow(), request_id=request_id_var.get(), ip=client_ip(request),
    )
    db.commit()
    return {"evidence": evidence_dict(evidence)}


@router.post("/tasks/{task_id}/evidence", status_code=201)
def create_evidence(
    task_id: uuid.UUID,
    body: EvidenceCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    evidence = service.create_evidence(
        db,
        actor=principal.participant,
        task_id=task_id,
        kind=body.kind,
        uri_or_text=body.uri_or_text,
        hash_value=body.hash,
        submission_id=body.submission_id,
        criterion=body.criterion,
        status=body.status,
        source_kind=body.source_kind,
        source_ref=body.source_ref,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"evidence": evidence_dict(evidence)}


@router.post(
    "/tasks/{task_id}/evidence/{evidence_id}/resolve", status_code=201
)
def resolve_evidence(
    task_id: uuid.UUID,
    evidence_id: uuid.UUID,
    body: EvidenceResolveRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:write")
    resolution = service.resolve_evidence(
        db,
        actor=principal.participant,
        task_id=task_id,
        evidence_id=evidence_id,
        status=body.status,
        reason=body.reason,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"evidence": evidence_dict(resolution)}


@router.get("/tasks/{task_id}/events")
def list_events(
    task_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    events = service.list_events(
        db, actor=principal.participant, task_id=task_id
    )
    return {"events": [task_event_dict(e) for e in events]}


@router.get("/tasks/{task_id}/policy-decisions")
def policy_decision(
    task_id: uuid.UUID,
    action: str = Query(...),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "tasks:read")
    return service.policy_decision(
        db, actor=principal.participant, task_id=task_id, action=action
    )
