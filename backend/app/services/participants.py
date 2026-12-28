"""Helpers for creating human participants and accounts."""

import re
import uuid
from datetime import datetime

from sqlalchemy import select, update, text
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.auth import ApiToken, AuthSession, LoginChallenge
from app.models.human_account import HumanAccount
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.task import Task
from app.models.work import Assignment, TaskEvent
from app.services.audit import record_audit
from app.services.outbox import record_event


def find_participant_by_handle(
    db: Session, handle: str
) -> Participant | None:
    return db.execute(
        select(Participant).where(Participant.handle == handle)
    ).scalar_one_or_none()


def find_account_by_email(
    db: Session, email: str, *, lock: bool = False
) -> HumanAccount | None:
    stmt = select(HumanAccount).where(HumanAccount.email == email)
    if lock:
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    return db.execute(stmt).scalar_one_or_none()


HANDLE_MIN_LENGTH = 3
HANDLE_MAX_LENGTH = 32
_HANDLE_DISALLOWED = re.compile(r"[^a-z0-9_.-]+")


def derive_handle(email: str) -> str:
    """Derive a valid handle from the local part of an email address.

    The result is lowercased, invalid runs are replaced with "-" (so
    ``d.z+test@example.org`` becomes ``d.z-test``), and it is padded with ``user``
    when shorter than the three-character minimum. Collisions are resolved by
    :func:`unique_handle`.
    """

    local = email.split("@", 1)[0].strip().lower()
    base = _HANDLE_DISALLOWED.sub("-", local).strip(".-")
    if not base:
        base = "user"
    if len(base) < HANDLE_MIN_LENGTH:
        base = (base + "user")[:HANDLE_MAX_LENGTH]
    return base[:HANDLE_MAX_LENGTH]


def _handle_used(db: Session, handle: str) -> bool:
    """Review #4: colleague handles, participant handles and reserved
    mentions share one public mention namespace."""

    if find_participant_by_handle(db, handle) is not None:
        return True
    from app.models.gateway import Colleague

    if db.scalar(select(Colleague.id).where(Colleague.handle == handle)) is not None:
        return True
    if db.scalar(text("select 1 from reserved_mention where handle=:h"), {"h": handle}):
        return True
    return False


def unique_handle(db: Session, email: str) -> str:
    """Return a handle derived from ``email`` that is not yet taken."""

    base = derive_handle(email)
    candidate = base
    suffix_number = 1
    while _handle_used(db, candidate):
        suffix_number += 1
        suffix = f"-{suffix_number}"
        candidate = (
            f"{base[: HANDLE_MAX_LENGTH - len(suffix)]}{suffix}"
        )
    return candidate


def resolve_handle(
    db: Session, *, handle: str | None, email: str
) -> str:
    """Use the explicit handle when given, otherwise derive a unique one."""

    cleaned = (handle or "").strip()
    if cleaned:
        return cleaned
    return unique_handle(db, email)


def create_human(
    db: Session,
    *,
    handle: str,
    display_name: str,
    email: str,
    password_hash: str,
    now: datetime,
) -> tuple[Participant, HumanAccount]:
    # Review #4: a human name takes the shared registry lock and must be free
    # in BOTH namespaces (participants and colleague cards) plus the reserve,
    # so uniqueness never depends on the creation order.
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    if db.scalar(text("select 1 from reserved_mention where handle=:h"), {"h": handle}):
        raise DomainError(status_code=409, reason_code="handle_reserved", message="handle reserved")
    from app.models.gateway import Colleague

    if db.scalar(select(Colleague.id).where(Colleague.handle == handle)) is not None:
        raise DomainError(
            status_code=409,
            reason_code="handle_taken",
            message=f"handle '{handle}' is already taken by a colleague",
        )
    if find_participant_by_handle(db, handle) is not None:
        raise DomainError(
            status_code=409,
            reason_code="handle_taken",
            message=f"handle '{handle}' is already taken",
        )
    participant = Participant(
        id=uuid.uuid4(),
        kind="human",
        handle=handle,
        display_name=display_name,
        created_at=now,
        updated_at=now,
    )
    db.add(participant)
    db.flush()
    account = HumanAccount(
        participant_id=participant.id,
        email=email,
        password_hash=password_hash,
        created_at=now,
    )
    db.add(account)
    db.flush()
    return participant, account


ACTIVE_TASK_STATES = ("in_progress", "in_review")


def archive_participant(
    db: Session,
    *,
    participant: Participant,
    actor_id: uuid.UUID,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> None:
    """Archive a participant and revoke everything that still grants access.

    Sessions, API tokens and pending second-factor challenges are invalidated;
    active task assignments are released through the normal task-event path so
    history stays append-only. A participant who still owns a project cannot be
    archived until ownership is transferred.
    """

    owned = db.execute(
        select(Membership)
        .where(
            Membership.participant_id == participant.id,
            Membership.scope_kind == "project",
            Membership.role == "owner",
            Membership.archived_at.is_(None),
        )
        .limit(1)
    ).scalars().first()
    if owned is not None:
        record_audit(
            db,
            action="participant.archive",
            result="deny",
            actor_participant_id=actor_id,
            target_type="participant",
            target_id=str(participant.id),
            project_id=owned.scope_id,
            reason="owner_is_required",
            request_id=request_id,
            ip=ip,
        )
        raise DomainError(
            status_code=409,
            reason_code="owner_is_required",
            message="transfer project ownership before archiving this participant",
            reasons=[
                {
                    "check": "authorization",
                    "decision": "deny",
                    "reason_code": "owner_is_required",
                    "message": "transfer project ownership first",
                }
            ],
        )

    from app.services.project_lead import protect, deny
    from app.models.gateway import Colleague
    # Review #3 / DOG-01.5 H2: canonical row-lock order for both archive
    # entry points is project -> Colleague -> Participant -> Task ->
    # Assignment. The lead guard locks the project rows FIRST so this
    # transaction can never hold the participant row while waiting for a
    # project row a harness/task command already holds (deadlock H2).
    protect(db, participant.id)
    db.execute(
        select(Colleague)
        .where(Colleague.participant_id == participant.id)
        .with_for_update()
    ).scalar_one_or_none()
    if db.scalar(select(Colleague.id).where(Colleague.participant_id == participant.id,
                                            Colleague.is_system_secretary.is_(True)).with_for_update()):
        deny("transfer_secretary_first", 409)
    db.refresh(participant, with_for_update=True)
    protect(db, participant.id, lock=False)
    if participant.archived_at is None:
        participant.archived_at = now
    # DOG-01: a colleague linked to an archived participant is archived too;
    # the two entities never contradict each other.
    from app.services import colleague_lifecycle

    colleague_lifecycle.on_participant_archived(db, participant.id)

    db.execute(
        update(AuthSession)
        .where(
            AuthSession.participant_id == participant.id,
            AuthSession.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    db.execute(
        update(ApiToken)
        .where(
            ApiToken.participant_id == participant.id,
            ApiToken.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    # Also revoke tokens issued by a human/admin but bound to this executor's
    # assignments (api_token.participant_id is the issuer, not the executor),
    # exactly like the colleague archive path does.
    colleague_lifecycle.revoke_assignment_tokens(db, participant.id, now=now)
    db.execute(
        update(LoginChallenge)
        .where(
            LoginChallenge.participant_id == participant.id,
            LoginChallenge.consumed_at.is_(None),
        )
        .values(consumed_at=now, locked_at=now)
    )

    assignment_ids = [
        row[0]
        for row in db.execute(
            select(Assignment.id)
            .where(
                Assignment.participant_id == participant.id,
                Assignment.released_at.is_(None),
            )
            .order_by(Assignment.id)
        ).all()
    ]
    if assignment_ids:
        # Lock order Task -> Assignment, same as the harness load path.
        locked_tasks = list(
            db.execute(
                select(Task)
                .where(
                    Task.id.in_(
                        select(Assignment.task_id).where(
                            Assignment.id.in_(assignment_ids)
                        )
                    )
                )
                .order_by(Task.id)
                .with_for_update()
            ).scalars()
        )
        tasks_by_id = {locked.id: locked for locked in locked_tasks}
        assignments = list(
            db.execute(
                select(Assignment)
                .where(Assignment.id.in_(assignment_ids))
                .order_by(Assignment.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ).scalars()
        )
    else:
        tasks_by_id = {}
        assignments = []
    for assignment in assignments:
        assignment.released_at = now
        # DOG-01.5 R3: a released assignment never keeps a live-looking
        # claim lease — the same fields disable clears via release_leases.
        assignment.claimed_at = None
        assignment.lease_expires_at = None
        assignment.claim_token_id = None
        assignment.claim_spec_revision_id = None
        task = tasks_by_id.get(assignment.task_id)
        if task is None or task.assignee_participant_id != participant.id:
            continue
        from_state = task.state
        version_before = task.version
        new_state = "planned" if from_state in ACTIVE_TASK_STATES else from_state
        task.assignee_participant_id = None
        task.state = new_state
        if new_state == "planned":
            task.done_at = None
        task.version = version_before + 1
        task.updated_at = now
        db.add(
            TaskEvent(
                id=uuid.uuid4(),
                task_id=task.id,
                from_state=from_state,
                to_state=new_state,
                command="unassign",
                actor_participant_id=actor_id,
                at=now,
                reason="participant archived",
                version_before=version_before,
                version_after=task.version,
            )
        )
        record_event(
            db,
            aggregate_type="task",
            aggregate_id=task.id,
            event_type="task.command",
            project_id=task.project_id,
            payload={
                "command": "unassign",
                "project_id": str(task.project_id),
                "task_id": str(task.id),
                "from_state": from_state,
                "to_state": new_state,
                "version": task.version,
            },
            now=now,
        )
        record_audit(
            db,
            action="task.unassign",
            result="allow",
            actor_participant_id=actor_id,
            target_type="task",
            target_id=str(task.id),
            project_id=task.project_id,
            reason="participant archived",
            request_id=request_id,
            ip=ip,
        )
    db.flush()
