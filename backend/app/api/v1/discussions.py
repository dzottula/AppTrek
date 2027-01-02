"""Discussions, messages, proposals and decisions API (ТЗ-02 C1)."""

import uuid

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.api import idempotency as idem
from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    require_csrf,
)
from app.api.v1.schemas import (
    DecisionCreateRequest,
    DiscussionArchiveRequest,
    DiscussionCreateRequest,
    DiscussionPatchRequest,
    MessageCreateRequest,
    MessageModerateRequest,
    MessagePatchRequest,
    ProposalCreateRequest,
    ProposalStateRequest,
)
from app.api.v1.serializers import (
    decision_dict,
    discussion_dict,
    message_dict,
    message_revision_dict,
    proposal_dict,
)
from app.config import Settings, get_settings
from app.core.logging import request_id_var
from app.models.collab import Discussion
from app.services import collab as service
from app.services import colleague_runtime
from app.services.auth import utcnow

router = APIRouter()


@router.post("/projects/{project_id}/discussions", status_code=201)
def create_discussion(
    project_id: uuid.UUID,
    body: DiscussionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    discussion = service.create_discussion(
        db,
        actor_id=principal.participant_id,
        project_id=project_id,
        title=body.title,
        task_id=body.task_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"discussion": discussion_dict(discussion)}


@router.get("/projects/{project_id}/discussions")
def list_discussions(
    project_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    discussions = service.list_discussions(
        db, actor_id=principal.participant_id, project_id=project_id
    )
    return {"discussions": [discussion_dict(d) for d in discussions]}


@router.get("/discussions/{discussion_id}")
def get_discussion(
    discussion_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    discussion = service.get_discussion(
        db, actor_id=principal.participant_id, discussion_id=discussion_id
    )
    return {"discussion": discussion_dict(discussion)}


@router.patch("/discussions/{discussion_id}")
def patch_discussion(
    discussion_id: uuid.UUID,
    body: DiscussionPatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    discussion = service.patch_discussion(
        db,
        actor_id=principal.participant_id,
        discussion_id=discussion_id,
        expected_version=body.expected_version,
        title=body.title,
        archived=body.archived,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"discussion": discussion_dict(discussion)}


@router.post("/discussions/{discussion_id}/archive")
def archive_discussion(
    discussion_id: uuid.UUID,
    body: DiscussionArchiveRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    discussion = service.archive_discussion(
        db,
        actor_id=principal.participant_id,
        discussion_id=discussion_id,
        expected_version=body.expected_version,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"discussion": discussion_dict(discussion)}


@router.get("/discussions/{discussion_id}/messages")
def list_messages(
    discussion_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    messages = service.list_messages(
        db, actor_id=principal.participant_id, discussion_id=discussion_id
    )
    return {"messages": [message_dict(m) for m in messages]}


@router.post("/discussions/{discussion_id}/messages", status_code=201)
def create_message(
    discussion_id: uuid.UUID,
    body: MessageCreateRequest,
    request: Request,
    idempotency_key: str | None = Header(
        default=None, alias="Idempotency-Key"
    ),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "discussions:write")
    service.require_discussion_access(
        db, actor_id=principal.participant_id, discussion_id=discussion_id
    )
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
        content = replay["body"]
        stored = content.get("message") if isinstance(content, dict) else None
        if isinstance(stored, dict):
            # The idempotency row must not store full message bodies; the
            # replay payload is identical because the request hash pins the
            # body to the original request.
            content = {"message": {**stored, "body": body.body}}
        return JSONResponse(status_code=replay["status"], content=content)
    try:
        message = service.create_message(
            db,
            actor_id=principal.participant_id,
            discussion_id=discussion_id,
            expected_version=body.expected_version,
            body=body.body,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        discussion = db.get(Discussion, discussion_id)
        if discussion is not None:
            colleague_runtime.schedule_mentions(
                db, discussion=discussion, message=message, now=utcnow(),
                interactive=principal.auth_kind == "session"
            )
        payload = {"message": message_dict(message)}
        cached = {
            "message": {
                key: value
                for key, value in payload["message"].items()
                if key != "body"
            }
        }
        idem.store(db, guard, status=201, body=cached)
        db.commit()
    except Exception:
        idem.discard(db, guard)
        raise
    return payload


@router.patch("/messages/{message_id}")
def edit_message(
    message_id: uuid.UUID,
    body: MessagePatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    message = service.edit_message(
        db,
        actor_id=principal.participant_id,
        message_id=message_id,
        expected_revision=body.expected_revision,
        body=body.body,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"message": message_dict(message)}


@router.post("/messages/{message_id}/moderate")
def moderate_message(
    message_id: uuid.UUID,
    body: MessageModerateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    message = service.moderate_message(
        db,
        actor_id=principal.participant_id,
        message_id=message_id,
        reason=body.reason,
        hidden=body.hidden,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"message": message_dict(message)}


@router.get("/messages/{message_id}/revisions")
def list_message_revisions(
    message_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    revisions = service.list_message_revisions(
        db, actor_id=principal.participant_id, message_id=message_id
    )
    return {"revisions": [message_revision_dict(r) for r in revisions]}


@router.get("/discussions/{discussion_id}/proposals")
def list_proposals(
    discussion_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    proposals = service.list_proposals(
        db, actor_id=principal.participant_id, discussion_id=discussion_id
    )
    return {"proposals": [
        proposal_dict(p, db=db, viewer_id=principal.participant_id) for p in proposals
    ]}


@router.post("/discussions/{discussion_id}/proposals", status_code=201)
def create_proposal(
    discussion_id: uuid.UUID,
    body: ProposalCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    proposal = service.create_proposal(
        db,
        actor_id=principal.participant_id,
        discussion_id=discussion_id,
        title=body.title,
        body=body.body,
        message_id=body.message_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"proposal": proposal_dict(proposal, db=db, viewer_id=principal.participant_id)}


@router.post("/proposals/{proposal_id}/decisions", status_code=201)
def decide_proposal(
    proposal_id: uuid.UUID,
    body: DecisionCreateRequest,
    request: Request,
    settings: Settings = Depends(get_settings),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    from sqlalchemy import select

    from app.models.collab import Proposal
    from app.models.gateway import Colleague
    from app.services import documents, knowledge_changes, knowledge_sources
    from app.services import project_lead as lead

    proposal = db.execute(
        select(Proposal).where(Proposal.id == proposal_id).with_for_update()
    ).scalar_one_or_none()
    change = proposal.document_change if proposal else None
    if change and change.get("v") == 2:
        # KNOW-04 v2 flow: every application guard runs BEFORE the decision is
        # written, so a conflicting proposal can never be accepted in-flight.
        discussion = db.get(
            Discussion, proposal.discussion_id, populate_existing=True, with_for_update=True
        )
        pid = discussion.project_id
        from app.core.errors import DomainError
        from app.services.membership import active_membership

        if discussion is None or active_membership(
            db, participant_id=principal.participant_id, scope_kind="project", scope_id=pid
        ) is None:
            raise DomainError(status_code=404, reason_code="not_found", message="proposal not found")
        # Idempotency first: a retry of a settled decision reports the settled
        # state instead of re-running application guards (KNOW-04.1 В4).
        if proposal.status == "deferred":
            raise DomainError(
                status_code=409,
                reason_code="invalid_proposal_state",
                message="the proposal status does not allow this transition",
            )
        if proposal.status != "open":
            raise DomainError(
                status_code=409,
                reason_code="already_decided",
                message="the proposal already has a decision",
            )
        if principal.auth_kind != "session" or discussion.archived_at or change["project"] != str(pid):
            lead.deny()
        lead.lock_project(db, pid)
        lead.check_owner(db, pid, principal.participant_id)
        recomputed = knowledge_changes.canonical_digest(change)
        if recomputed != change.get("digest") or body.document_digest != change.get("digest"):
            lead.deny("stale_proposal", 409)
        if body.decision == "accept":
            enforce_scope(principal, "documents:write")
            author = db.scalar(
                select(Colleague)
                .where(Colleague.participant_id == proposal.created_by)
                .with_for_update(read=True)
                .execution_options(populate_existing=True)
            )
            # The author is the system secretary of its own channel: no
            # membership gate applies, the seat itself is the authority.
            if (
                author is None
                or not author.is_system_secretary
                or author.seat_version != change["version"]
                or author.kind != "internal"
                or author.status != "active"
            ):
                lead.deny("stale_proposal", 409)
            if change.get("appliable") is False:
                lead.deny("git_import_read_only", 422)
            knowledge_changes.verify(db, project_id=pid, change=change)
            # KNOW-04.2 §5.3: agreement is not an automatic licence to publish
            # closed-channel materials; the owner must confirm explicitly,
            # before any decision is written.
            if knowledge_sources.closed_source_refs(db, change.get("sources")):
                if not body.confirm_closed_sources:
                    raise DomainError(
                        status_code=422,
                        reason_code="closed_sources_confirmation_required",
                        message=(
                            "the proposal relies on closed-channel materials; "
                            "confirm publication explicitly"
                        ),
                    )
        decision = service.decide_proposal(
            db,
            actor_id=principal.participant_id,
            proposal_id=proposal_id,
            decision=body.decision,
            rationale=body.rationale,
            now=utcnow(),
            request_id=request_id_var.get(),
            ip=client_ip(request),
        )
        if body.decision == "accept":
            knowledge_changes.apply(
                db,
                proposal=proposal,
                change=change,
                actor_id=principal.participant_id,
                now=utcnow(),
                max_bytes=settings.colleague_document_max_bytes,
                closed_sources_confirmed=bool(body.confirm_closed_sources),
            )
        db.commit()
        proposal = db.get(Proposal, proposal_id)
        return {"decision": decision_dict(decision), "proposal": proposal_dict(
            proposal, db=db, viewer_id=principal.participant_id)}
    decision = service.decide_proposal(
        db,
        actor_id=principal.participant_id,
        proposal_id=proposal_id,
        decision=body.decision,
        rationale=body.rationale,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    proposal = db.get(Proposal, proposal_id)
    change = proposal.document_change
    if change and body.decision == "accept":
        enforce_scope(principal, "documents:write")
        discussion = db.get(Discussion, proposal.discussion_id, populate_existing=True, with_for_update=True)
        pid = discussion.project_id
        if principal.auth_kind != "session" or discussion.archived_at or change["project"] != str(pid):
            lead.deny()
        lead.lock_project(db, pid)
        lead.check_owner(db, pid, principal.participant_id)
        lead.eligible(db, pid, proposal.created_by, "internal")
        author = db.scalar(select(Colleague).where(Colleague.participant_id == proposal.created_by))
        if (not author.is_system_secretary or author.seat_version != change["version"]
                or body.document_digest != change["digest"] or documents.sha256_of(proposal.body) != change["digest"]):
            lead.deny("stale_proposal",409)
        key = change["key"]
        documents._lock_key(db, pid, key)
        doc = documents.get_document_by_key(db, project_id=pid, key=key)
        base = documents.latest_revision(db, doc.id) if doc else None
        if (str(base.id) if base else None) != change["base"]:
            lead.deny("document_changed",409)
        documents.upload(db, project_id=pid, key=key, title=proposal.title, content=proposal.body,
                         actor_id=proposal.created_by, now=utcnow(), max_bytes=settings.colleague_document_max_bytes)
    db.commit()
    return {"decision": decision_dict(decision)}


@router.get("/proposals/{proposal_id}")
def get_proposal(
    proposal_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:read")
    from app.services import knowledge_changes

    data = knowledge_changes.proposal_detail(
        db, proposal_id=proposal_id, viewer_id=principal.participant_id
    )
    return {"proposal": data}


@router.post("/proposals/{proposal_id}/defer", status_code=200)
def defer_proposal(
    proposal_id: uuid.UUID,
    body: ProposalStateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    proposal = service.defer_proposal(
        db,
        actor_id=principal.participant_id,
        proposal_id=proposal_id,
        rationale=body.rationale,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"proposal": proposal_dict(proposal, db=db, viewer_id=principal.participant_id)}


@router.post("/proposals/{proposal_id}/reopen", status_code=200)
def reopen_proposal(
    proposal_id: uuid.UUID,
    body: ProposalStateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "discussions:write")
    proposal = service.reopen_proposal(
        db,
        actor_id=principal.participant_id,
        proposal_id=proposal_id,
        rationale=body.rationale,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {"proposal": proposal_dict(proposal, db=db, viewer_id=principal.participant_id)}
