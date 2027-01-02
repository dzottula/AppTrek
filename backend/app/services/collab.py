"""Discussions, messages, proposals and decisions.

Access is only through active project membership; a non-member (including an
instance administrator without membership) receives ``404`` exactly like the
task endpoints. Message edits append an immutable revision and never rewrite
history. Each mutation writes an ``audit_event`` whose details contain only
identifiers, never message bodies.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import (
    Decision,
    Discussion,
    Message,
    MessageRevision,
    Proposal,
)
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.task import Task
from app.policy import engine
from app.services.audit import record_audit
from app.services.membership import active_membership
from app.services.outbox import record_event

READ_ROLES = frozenset({"owner", "admin", "member", "viewer"})
WRITE_ROLES = frozenset({"owner", "admin", "member"})
ADMIN_ROLES = frozenset({"owner", "admin"})


def _not_found(kind: str = "discussion") -> DomainError:
    return DomainError(
        status_code=404,
        reason_code="not_found",
        message=f"{kind} not found",
        reasons=[
            {
                "check": "authorization",
                "decision": "deny",
                "reason_code": "not_a_member",
                "message": f"{kind} not found or not accessible",
            }
        ],
    )


def _stale_version() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="stale_version",
        message="discussion version does not match the expected version",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "stale_version",
                "message": "discussion version does not match the expected version",
            }
        ],
    )


def _stale_revision() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="stale_revision",
        message="message revision does not match the expected revision",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "stale_revision",
                "message": "message revision does not match the expected revision",
            }
        ],
    )


def _invalid_state(message: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="invalid_state",
        message=message,
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "invalid_state",
                "message": message,
            }
        ],
    )


def _already_decided() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="already_decided",
        message="the proposal already has a decision",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "already_decided",
                "message": "the proposal already has a decision",
            }
        ],
    )


def _invalid_proposal_state() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="invalid_proposal_state",
        message="the proposal status does not allow this transition",
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "invalid_proposal_state",
                "message": "the proposal status does not allow this transition",
            }
        ],
    )


def _require_write(membership: Membership) -> None:
    if membership.role not in WRITE_ROLES:
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="participant role does not permit this action",
        )


def _audit(
    db: Session,
    *,
    action: str,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    target_type: str,
    target_id: uuid.UUID | str,
    request_id: str | None,
    ip: str | None,
    details: dict | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result="allow",
        actor_participant_id=actor_id,
        target_type=target_type,
        target_id=str(target_id),
        project_id=project_id,
        request_id=request_id,
        ip=ip,
        details=details,
    )


def require_discussion_access(
    db: Session, *, actor_id: uuid.UUID, discussion_id: uuid.UUID
) -> None:
    """Membership gate used before idempotency replay on message creation."""

    discussion = db.get(Discussion, discussion_id)
    if discussion is None or discussion.kind != "ordinary":
        raise _not_found("discussion")
    membership = active_membership(
        db,
        participant_id=actor_id,
        scope_kind="project",
        scope_id=discussion.project_id,
    )
    if membership is None:
        raise DomainError(
            status_code=403,
            reason_code="not_a_member",
            message="participant is not an active member of the project",
            reasons=[
                {
                    "check": "authorization",
                    "decision": "deny",
                    "reason_code": "not_a_member",
                    "message": "participant is not an active member of the project",
                }
            ],
        )


def _load_project(
    db: Session, *, actor_id: uuid.UUID, project_id: uuid.UUID
) -> tuple[Project, Membership]:
    project = db.get(Project, project_id)
    membership = (
        active_membership(
            db,
            participant_id=actor_id,
            scope_kind="project",
            scope_id=project_id,
        )
        if project is not None
        else None
    )
    if project is None or membership is None:
        raise _not_found("project")
    return project, membership


def _load_discussion(
    db: Session,
    *,
    actor_id: uuid.UUID,
    discussion_id: uuid.UUID,
    lock: bool = False,
) -> tuple[Discussion, Membership]:
    stmt = select(Discussion).where(Discussion.id == discussion_id)
    if lock:
        stmt = stmt.with_for_update()
    discussion = db.execute(stmt).scalar_one_or_none()
    if discussion is None or discussion.kind != "ordinary":
        raise _not_found("discussion")
    membership = active_membership(
        db,
        participant_id=actor_id,
        scope_kind="project",
        scope_id=discussion.project_id,
    )
    if membership is None:
        raise _not_found("discussion")
    return discussion, membership


def _load_message(
    db: Session,
    *,
    actor_id: uuid.UUID,
    message_id: uuid.UUID,
    lock: bool = False,
) -> tuple[Message, Discussion, Membership]:
    stmt = select(Message).where(Message.id == message_id)
    if lock:
        stmt = stmt.with_for_update()
    message = db.execute(stmt).scalar_one_or_none()
    if message is None:
        raise _not_found("message")
    discussion, membership = _load_discussion(
        db, actor_id=actor_id, discussion_id=message.discussion_id
    )
    return message, discussion, membership


def create_discussion(
    db: Session,
    *,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    title: str,
    task_id: uuid.UUID | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Discussion:
    project, membership = _load_project(db, actor_id=actor_id, project_id=project_id)
    _require_write(membership)
    if project.status == "archived":
        raise _invalid_state("project is archived")
    if task_id is not None:
        task = db.get(Task, task_id)
        if task is None or task.project_id != project_id:
            raise _not_found("task")

    discussion = Discussion(
        id=uuid.uuid4(),
        project_id=project_id,
        task_id=task_id,
        title=title,
        created_by=actor_id,
        created_at=now,
        archived_at=None,
        version=1,
    )
    db.add(discussion)
    db.flush()
    _audit(
        db,
        action="discussion.create",
        actor_id=actor_id,
        project_id=project_id,
        target_type="discussion",
        target_id=discussion.id,
        request_id=request_id,
        ip=ip,
        details={"task_id": str(task_id) if task_id else None},
    )
    record_event(
        db,
        aggregate_type="discussion",
        aggregate_id=discussion.id,
        event_type="discussion.created",
        project_id=project_id,
        payload={
            "discussion_id": str(discussion.id),
            "task_id": str(task_id) if task_id else None,
            "version": discussion.version,
        },
        now=now,
    )
    db.flush()
    return discussion


def list_discussions(
    db: Session, *, actor_id: uuid.UUID, project_id: uuid.UUID
) -> list[Discussion]:
    _load_project(db, actor_id=actor_id, project_id=project_id)
    return list(
        db.execute(
            select(Discussion)
            .where(Discussion.project_id == project_id, Discussion.kind == "ordinary")
            .order_by(Discussion.created_at, Discussion.id)
        ).scalars()
    )


def get_discussion(
    db: Session, *, actor_id: uuid.UUID, discussion_id: uuid.UUID
) -> Discussion:
    discussion, _membership = _load_discussion(
        db, actor_id=actor_id, discussion_id=discussion_id
    )
    return discussion


def patch_discussion(
    db: Session,
    *,
    actor_id: uuid.UUID,
    discussion_id: uuid.UUID,
    expected_version: int,
    title: str | None,
    archived: bool | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Discussion:
    discussion, membership = _load_discussion(
        db, actor_id=actor_id, discussion_id=discussion_id, lock=True
    )
    _require_write(membership)
    if discussion.version != expected_version:
        raise _stale_version()

    if title is not None:
        discussion.title = title
    if archived is not None:
        discussion.archived_at = now if archived else None
    discussion.version = discussion.version + 1
    db.flush()
    _audit(
        db,
        action="discussion.patch",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="discussion",
        target_id=discussion.id,
        request_id=request_id,
        ip=ip,
        details={"version": discussion.version},
    )
    db.flush()
    return discussion


def archive_discussion(
    db: Session,
    *,
    actor_id: uuid.UUID,
    discussion_id: uuid.UUID,
    expected_version: int,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Discussion:
    discussion, membership = _load_discussion(
        db, actor_id=actor_id, discussion_id=discussion_id, lock=True
    )
    _require_write(membership)
    if discussion.version != expected_version:
        raise _stale_version()
    if discussion.archived_at is not None:
        raise _invalid_state("discussion is already archived")
    discussion.archived_at = now
    discussion.version = discussion.version + 1
    db.flush()
    _audit(
        db,
        action="discussion.archive",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="discussion",
        target_id=discussion.id,
        request_id=request_id,
        ip=ip,
        details={"version": discussion.version},
    )
    db.flush()
    return discussion


def list_messages(
    db: Session, *, actor_id: uuid.UUID, discussion_id: uuid.UUID
) -> list[Message]:
    _load_discussion(db, actor_id=actor_id, discussion_id=discussion_id)
    return list(
        db.execute(
            select(Message)
            .where(Message.discussion_id == discussion_id)
            .order_by(Message.number)
        ).scalars()
    )


def create_message(
    db: Session,
    *,
    actor_id: uuid.UUID,
    discussion_id: uuid.UUID,
    expected_version: int,
    body: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Message:
    discussion, membership = _load_discussion(
        db, actor_id=actor_id, discussion_id=discussion_id, lock=True
    )
    _require_write(membership)
    if discussion.archived_at is not None:
        raise _invalid_state("discussion is archived")
    if discussion.version != expected_version:
        raise _stale_version()

    max_number = (
        db.execute(
            select(func.max(Message.number)).where(
                Message.discussion_id == discussion.id
            )
        ).scalar()
        or 0
    )
    message = Message(
        id=uuid.uuid4(),
        discussion_id=discussion.id,
        number=max_number + 1,
        author_participant_id=actor_id,
        body=body,
        created_at=now,
        current_revision_number=1,
    )
    db.add(message)
    db.flush()
    db.add(
        MessageRevision(
            id=uuid.uuid4(),
            message_id=message.id,
            number=1,
            body=body,
            edited_by=actor_id,
            created_at=now,
        )
    )
    discussion.version = discussion.version + 1
    db.flush()
    _audit(
        db,
        action="message.create",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="message",
        target_id=message.id,
        request_id=request_id,
        ip=ip,
        details={
            "discussion_id": str(discussion.id),
            "number": message.number,
        },
    )
    record_event(
        db,
        aggregate_type="message",
        aggregate_id=message.id,
        event_type="message.created",
        project_id=discussion.project_id,
        payload={
            "discussion_id": str(discussion.id),
            "message_id": str(message.id),
            "number": message.number,
        },
        now=now,
    )
    db.flush()
    return message


def edit_message(
    db: Session,
    *,
    actor_id: uuid.UUID,
    message_id: uuid.UUID,
    expected_revision: int,
    body: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Message:
    message, discussion, membership = _load_message(
        db, actor_id=actor_id, message_id=message_id, lock=True
    )
    _require_write(membership)
    if message.author_participant_id != actor_id:
        raise DomainError(
            status_code=403,
            reason_code="not_message_author",
            message="only the author may edit a message",
        )
    if discussion.archived_at is not None:
        raise _invalid_state("discussion is archived")
    if message.current_revision_number != expected_revision:
        raise _stale_revision()

    new_number = message.current_revision_number + 1
    db.add(
        MessageRevision(
            id=uuid.uuid4(),
            message_id=message.id,
            number=new_number,
            body=body,
            edited_by=actor_id,
            created_at=now,
        )
    )
    message.body = body
    message.current_revision_number = new_number
    db.flush()
    _audit(
        db,
        action="message.edit",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="message",
        target_id=message.id,
        request_id=request_id,
        ip=ip,
        details={"revision": new_number},
    )
    db.flush()
    return message


def moderate_message(
    db: Session,
    *,
    actor_id: uuid.UUID,
    message_id: uuid.UUID,
    reason: str,
    hidden: bool,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Message:
    message, discussion, membership = _load_message(
        db, actor_id=actor_id, message_id=message_id, lock=True
    )
    if membership.role not in ADMIN_ROLES:
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a project administrator may moderate a message",
        )
    if not reason or not reason.strip():
        raise DomainError(
            status_code=422,
            reason_code="reason_required",
            message="moderation requires an explicit reason",
        )

    message.moderated_at = now
    message.moderated_by = actor_id
    message.moderation_reason = reason
    message.hidden_at = now if hidden else None
    db.flush()
    _audit(
        db,
        action="message.moderate",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="message",
        target_id=message.id,
        request_id=request_id,
        ip=ip,
        details={"hidden": hidden, "author": str(message.author_participant_id)},
    )
    record_event(
        db,
        aggregate_type="message",
        aggregate_id=message.id,
        event_type="message.moderated",
        project_id=discussion.project_id,
        payload={
            "discussion_id": str(discussion.id),
            "message_id": str(message.id),
            "hidden": hidden,
        },
        now=now,
    )
    db.flush()
    return message


def list_message_revisions(
    db: Session, *, actor_id: uuid.UUID, message_id: uuid.UUID
) -> list[MessageRevision]:
    message, _discussion, _membership = _load_message(
        db, actor_id=actor_id, message_id=message_id
    )
    return list(
        db.execute(
            select(MessageRevision)
            .where(MessageRevision.message_id == message.id)
            .order_by(MessageRevision.number)
        ).scalars()
    )


def _require_secretary_author(db: Session, actor_id: uuid.UUID) -> None:
    """Only the active system secretary may propose in its own channel."""

    from app.models.gateway import Colleague

    colleague = db.scalar(
        select(Colleague).where(Colleague.participant_id == actor_id)
    )
    if (
        colleague is None
        or not colleague.is_system_secretary
        or colleague.status != "active"
        or colleague.kind != "internal"
    ):
        raise _not_found("discussion")


def _load_proposal_discussion(
    db: Session, *, actor_id: uuid.UUID, proposal: Proposal
) -> tuple[Discussion, Membership]:
    """Discussion + membership for a proposal; secretary channels allowed."""

    discussion = db.get(Discussion, proposal.discussion_id)
    if discussion is None:
        raise _not_found("proposal")
    membership = active_membership(
        db,
        participant_id=actor_id,
        scope_kind="project",
        scope_id=discussion.project_id,
    )
    if membership is None:
        raise _not_found("proposal")
    return discussion, membership


def list_proposals(
    db: Session, *, actor_id: uuid.UUID, discussion_id: uuid.UUID
) -> list[Proposal]:
    _load_discussion(db, actor_id=actor_id, discussion_id=discussion_id)
    return list(
        db.execute(
            select(Proposal)
            .where(Proposal.discussion_id == discussion_id)
            .order_by(Proposal.created_at, Proposal.id)
        ).scalars()
    )


def create_proposal(
    db: Session,
    *,
    actor_id: uuid.UUID,
    discussion_id: uuid.UUID,
    title: str,
    body: str,
    message_id: uuid.UUID | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Proposal:
    discussion = db.execute(
        select(Discussion).where(Discussion.id == discussion_id).with_for_update()
    ).scalar_one_or_none()
    if discussion is None:
        raise _not_found("discussion")
    if discussion.kind == "secretary":
        # The secretary channel has no membership gate for its author: the
        # writer is the system secretary itself, scheduled by the owner.
        _require_secretary_author(db, actor_id)
    else:
        membership = active_membership(
            db,
            participant_id=actor_id,
            scope_kind="project",
            scope_id=discussion.project_id,
        )
        if membership is None:
            raise _not_found("discussion")
        _require_write(membership)
    if discussion.archived_at is not None:
        raise _invalid_state("discussion is archived")
    if message_id is not None:
        message = db.get(Message, message_id)
        if message is None or message.discussion_id != discussion.id:
            raise _not_found("message")

    proposal = Proposal(
        id=uuid.uuid4(),
        discussion_id=discussion.id,
        message_id=message_id,
        title=title,
        body=body,
        status="open",
        created_by=actor_id,
        created_at=now,
        decided_at=None,
    )
    db.add(proposal)
    db.flush()
    _audit(
        db,
        action="proposal.create",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="proposal",
        target_id=proposal.id,
        request_id=request_id,
        ip=ip,
        details={"message_id": str(message_id) if message_id else None},
    )
    record_event(
        db,
        aggregate_type="proposal",
        aggregate_id=proposal.id,
        event_type="proposal.created",
        project_id=discussion.project_id,
        payload={
            "proposal_id": str(proposal.id),
            "discussion_id": str(discussion.id),
            "status": proposal.status,
        },
        now=now,
    )
    db.flush()
    return proposal


def decide_proposal(
    db: Session,
    *,
    actor_id: uuid.UUID,
    proposal_id: uuid.UUID,
    decision: str,
    rationale: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Decision:
    proposal = db.execute(
        select(Proposal).where(Proposal.id == proposal_id).with_for_update()
    ).scalar_one_or_none()
    if proposal is None:
        raise _not_found("proposal")
    discussion, membership = _load_proposal_discussion(
        db, actor_id=actor_id, proposal=proposal
    )
    actor = db.get(Participant, actor_id)
    if actor is None:
        raise _not_found("participant")
    outcome = engine.evaluate(
        db,
        action="decide_proposal",
        participant=actor,
        project_id=discussion.project_id,
        membership=membership,
        human_approval=actor.kind == "human",
    )
    if outcome.decision != "allow":
        raise DomainError(
            status_code=403 if outcome.decision == "deny" else 409,
            reason_code=outcome.reason_code,
            message="proposal decision is not permitted",
            reasons=outcome.reasons,
        )

    if proposal.status == "deferred":
        # A deferred proposal is neither accepted nor rejected (KNOW-04.1 В3):
        # it must be reopened before it can be decided.
        raise _invalid_proposal_state()
    existing = db.execute(
        select(Decision.id).where(Decision.proposal_id == proposal.id)
    ).first()
    if existing is not None or proposal.status != "open":
        raise _already_decided()

    record = Decision(
        id=uuid.uuid4(),
        proposal_id=proposal.id,
        decision=decision,
        rationale=rationale,
        decided_by=actor_id,
        created_at=now,
    )
    db.add(record)
    proposal.status = "accepted" if decision == "accept" else "rejected"
    proposal.decided_at = now
    db.flush()
    _audit(
        db,
        action="proposal.decide",
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="proposal",
        target_id=proposal.id,
        request_id=request_id,
        ip=ip,
        details={"decision": decision},
    )
    record_event(
        db,
        aggregate_type="proposal",
        aggregate_id=proposal.id,
        event_type="proposal.decided",
        project_id=discussion.project_id,
        payload={
            "proposal_id": str(proposal.id),
            "discussion_id": str(discussion.id),
            "decision": decision,
            "status": proposal.status,
        },
        now=now,
    )
    db.flush()
    return record


def _defer_transition(
    db: Session,
    *,
    actor_id: uuid.UUID,
    proposal_id: uuid.UUID,
    now: datetime,
    request_id: str | None,
    ip: str | None,
    action: str,
    from_status: str,
    to_status: str,
    event_type: str,
) -> Proposal:
    proposal = db.execute(
        select(Proposal).where(Proposal.id == proposal_id).with_for_update()
    ).scalar_one_or_none()
    if proposal is None:
        raise _not_found("proposal")
    discussion, membership = _load_proposal_discussion(
        db, actor_id=actor_id, proposal=proposal
    )
    if discussion.kind == "secretary":
        # KNOW-04.2 §5.3: secretary-channel materials are owner-only, the
        # policy gate alone (owner/admin) is not enough here.
        from app.services import secretary_chat

        secretary_chat.access(db, discussion.project_id, actor_id)
    actor = db.get(Participant, actor_id)
    if actor is None:
        raise _not_found("participant")
    outcome = engine.evaluate(
        db,
        action="decide_proposal",
        participant=actor,
        project_id=discussion.project_id,
        membership=membership,
        human_approval=actor.kind == "human",
    )
    if outcome.decision != "allow":
        raise DomainError(
            status_code=403 if outcome.decision == "deny" else 409,
            reason_code=outcome.reason_code,
            message="proposal state change is not permitted",
            reasons=outcome.reasons,
        )
    if proposal.status != from_status:
        raise _invalid_proposal_state()
    proposal.status = to_status
    db.flush()
    _audit(
        db,
        action=action,
        actor_id=actor_id,
        project_id=discussion.project_id,
        target_type="proposal",
        target_id=proposal.id,
        request_id=request_id,
        ip=ip,
        details={"status": to_status},
    )
    record_event(
        db,
        aggregate_type="proposal",
        aggregate_id=proposal.id,
        event_type=event_type,
        project_id=discussion.project_id,
        payload={
            "proposal_id": str(proposal.id),
            "discussion_id": str(discussion.id),
            "status": to_status,
        },
        now=now,
    )
    db.flush()
    return proposal


def defer_proposal(
    db: Session,
    *,
    actor_id: uuid.UUID,
    proposal_id: uuid.UUID,
    rationale: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Proposal:
    """Postpone an open proposal; no decision record is written (В3)."""

    del rationale  # required by the API contract, never stored in content
    return _defer_transition(
        db,
        actor_id=actor_id,
        proposal_id=proposal_id,
        now=now,
        request_id=request_id,
        ip=ip,
        action="proposal.defer",
        from_status="open",
        to_status="deferred",
        event_type="proposal.deferred",
    )


def reopen_proposal(
    db: Session,
    *,
    actor_id: uuid.UUID,
    proposal_id: uuid.UUID,
    rationale: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Proposal:
    """Return a deferred proposal to consideration (В3)."""

    del rationale  # required by the API contract, never stored in content
    return _defer_transition(
        db,
        actor_id=actor_id,
        proposal_id=proposal_id,
        now=now,
        request_id=request_id,
        ip=ip,
        action="proposal.reopen",
        from_status="deferred",
        to_status="open",
        event_type="proposal.reopened",
    )
