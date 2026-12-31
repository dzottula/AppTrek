"""Colleague runtime API: runs, context manifests, tool calls and proposals."""

import uuid

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.serializers import (
    colleague_run_dict,
    colleague_tool_call_dict,
    context_manifest_dict,
    task_dict,
    task_proposal_dict,
)
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.models.colleague_runtime import (
    ColleagueRun,
    ColleagueToolCall,
    ContextManifest,
    TaskProposal,
)
from app.services import tasks as tasks_service
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.collab import READ_ROLES, WRITE_ROLES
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
    roles = WRITE_ROLES if write else READ_ROLES
    if membership is None or membership.role not in roles:
        raise DomainError(
            status_code=404, reason_code="not_found", message="project not found"
        )


def _not_found(kind: str) -> DomainError:
    return DomainError(
        status_code=404, reason_code="not_found", message=f"{kind} not found"
    )


@router.get("/discussions/{discussion_id}/runs")
def list_discussion_runs(
    discussion_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "runs:read")
    from app.models.collab import Discussion

    discussion = db.get(Discussion, discussion_id)
    if discussion is None or discussion.kind != "ordinary":
        raise _not_found("discussion")
    _require_project_access(db, principal, discussion.project_id, write=False)
    runs = list(
        db.execute(
            select(ColleagueRun)
            .where(ColleagueRun.discussion_id == discussion_id)
            .order_by(ColleagueRun.created_at)
        ).scalars()
    )
    return {"runs": [colleague_run_dict(run) for run in runs]}


@router.get("/runs/{run_id}")
def get_run(
    run_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "runs:read")
    run = db.get(ColleagueRun, run_id)
    from app.models.collab import Discussion

    discussion = (
        db.get(Discussion, run.discussion_id) if run is not None else None
    )
    if run is None or discussion is None:
        raise _not_found("run")
    if discussion.kind == "secretary":
        # KNOW-04: the channel run is readable by the owner and the lead,
        # exactly like the channel itself; everyone else gets 404.
        from app.services import secretary_chat

        secretary_chat.access(db, run.project_id, principal.participant_id)
    elif discussion.kind == "ordinary":
        _require_project_access(db, principal, run.project_id, write=False)
    else:
        raise _not_found("run")
    manifests = list(
        db.execute(
            select(ContextManifest)
            .where(ContextManifest.run_id == run.id)
            .order_by(ContextManifest.step, ContextManifest.created_at)
        ).scalars()
    )
    manifest = manifests[0] if manifests else None
    calls = list(
        db.execute(
            select(ColleagueToolCall)
            .where(ColleagueToolCall.run_id == run.id)
            .order_by(ColleagueToolCall.step, ColleagueToolCall.created_at)
        ).scalars()
    )
    return {
        "run": colleague_run_dict(run),
        "manifest": context_manifest_dict(manifest) if manifest else None,
        "manifests": [context_manifest_dict(item) for item in manifests],
        "tool_calls": [colleague_tool_call_dict(call) for call in calls],
    }


@router.get("/projects/{project_id}/task-proposals")
def list_task_proposals(
    project_id: uuid.UUID,
    status: str | None = Query(default=None),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "proposals:read")
    _require_project_access(db, principal, project_id, write=False)
    statement = select(TaskProposal).where(TaskProposal.project_id == project_id)
    if status is not None:
        statement = statement.where(TaskProposal.status == status)
    proposals = list(
        db.execute(statement.order_by(TaskProposal.created_at.desc())).scalars()
    )
    return {"proposals": [task_proposal_dict(p) for p in proposals]}


def _locked_proposal(
    db: Session, principal: Principal, proposal_id: uuid.UUID
) -> TaskProposal:
    proposal = db.execute(
        select(TaskProposal)
        .where(TaskProposal.id == proposal_id)
        .with_for_update()
    ).scalar_one_or_none()
    if proposal is None:
        raise _not_found("task proposal")
    _require_project_access(db, principal, proposal.project_id, write=True)
    return proposal


@router.post("/task-proposals/{proposal_id}/approve")
def approve_task_proposal(
    proposal_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "proposals:write")
    proposal = _locked_proposal(db, principal, proposal_id)
    if proposal.status != "open":
        raise DomainError(
            status_code=409,
            reason_code="invalid_state",
            message="task proposal is not open",
        )
    task = tasks_service.create_task(
        db,
        actor=principal.participant,
        project_id=proposal.project_id,
        title=proposal.title,
        description=proposal.description,
        risk=proposal.risk,
        autonomy=proposal.autonomy,
        formality=proposal.formality,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    proposal.status = "accepted"
    proposal.created_task_id = task.id
    proposal.decided_by = principal.participant_id
    proposal.decided_at = utcnow()
    record_audit(
        db,
        action="task_proposal.approve",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="task_proposal",
        target_id=str(proposal.id),
        project_id=proposal.project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={"task_id": str(task.id)},
    )
    db.commit()
    return {"proposal": task_proposal_dict(proposal), "task": task_dict(task)}


@router.post("/task-proposals/{proposal_id}/reject")
def reject_task_proposal(
    proposal_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "proposals:write")
    proposal = _locked_proposal(db, principal, proposal_id)
    if proposal.status != "open":
        raise DomainError(
            status_code=409,
            reason_code="invalid_state",
            message="task proposal is not open",
        )
    proposal.status = "rejected"
    proposal.decided_by = principal.participant_id
    proposal.decided_at = utcnow()
    record_audit(
        db,
        action="task_proposal.reject",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="task_proposal",
        target_id=str(proposal.id),
        project_id=proposal.project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"proposal": task_proposal_dict(proposal)}
