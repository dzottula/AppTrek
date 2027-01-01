"""Task lifecycle: Kanban commands, spec revisions and work artefacts.

Every state change goes through an explicit command, bumps ``task.version``
under a row lock and appends an immutable ``task_event``. Additive facts
(submission, review, evidence, approval) do not bump the version but are still
journalled. Each mutation also writes an ``audit_event``.
"""

from __future__ import annotations

import re
import uuid
from datetime import datetime

from sqlalchemy import func, select, text, update
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.repository import Publication, RepositoryBinding
from app.models.task import Task
from app.models.work import (
    EVIDENCE_STATUSES,
    Approval,
    Assignment,
    Evidence,
    Review,
    ReviewResolution,
    Run,
    SpecRevision,
    Submission,
    TaskEvent,
)
from app.policy.engine import (
    ADMIN_ROLES,
    AUTONOMY_ORDER,
    REASON_NEEDS_HUMAN_APPROVAL,
    REASON_NOT_FEASIBLE,
    STOP_REASON_CODES,
    effective_autonomy,
    evaluate,
    latest_policy,
    task_subject_snapshot,
)
from app.services import colleague_lifecycle
from app.services.audit import record_audit
from app.services.membership import active_membership
from app.services.outbox import record_event
from app.services.specs import execution_revision

# command -> {from_state: to_state}
TRANSITIONS: dict[str, dict[str, str]] = {
    "plan": {"idea": "planned"},
    "start": {"planned": "in_progress"},
    "submit_review": {"in_progress": "in_review"},
    "approve": {"in_review": "done"},
    "request_changes": {"in_review": "in_progress"},
    "reopen": {"done": "planned"},
}
COMMANDS = frozenset(TRANSITIONS) | {"archive"}
STATES_REQUIRING_ASSIGNEE = frozenset({"in_progress", "in_review"})

RISK_ORDER = {"low": 0, "medium": 1, "high": 2, "critical": 3}
FORMALITY_ORDER = {"l0": 0, "l1": 1, "l2": 2}

# Evidence whose source is controlled by the server (adapter, worker) cannot be
# faked by the client; a criterion that names one of these kinds is only
# satisfied by server-verified evidence.
TRUSTED_EVIDENCE_SOURCES = frozenset(
    {"github", "ci", "publication", "server", "adapter"}
)


def _relaxes(field: str, old: str, new: str) -> bool:
    """True when a profile change lowers mandatory requirements."""

    if field == "risk":
        return RISK_ORDER[new] < RISK_ORDER[old]
    if field == "autonomy":
        return AUTONOMY_ORDER[new] > AUTONOMY_ORDER[old]
    return FORMALITY_ORDER[new] < FORMALITY_ORDER[old]


def _message(reason_code: str) -> str:
    return {
        "not_a_member": "participant is not an active member of the project",
        "insufficient_role": "participant role does not permit this action",
        "policy_denied": "the project policy forbids this action",
        "needs_human_approval": "a human approval is required before this action",
        "not_feasible": "the action cannot be executed at this stage",
        "task_dependencies_open": "task prerequisites must be completed and unarchived",
        "stale_version": "task version does not match the expected version",
        "invalid_transition": "the command is not valid for the current state",
        "not_found": "task not found",
        "stopped_installation": "the installation is stopped",
        "stopped_project": "the project is stopped",
        "stopped_participant": "the participant is stopped",
    }.get(reason_code, "the operation was rejected")


def _not_found() -> DomainError:
    return DomainError(
        status_code=404,
        reason_code="not_found",
        message="task not found",
        reasons=[
            {
                "check": "authorization",
                "decision": "deny",
                "reason_code": "not_a_member",
                "message": "task not found or not accessible",
            }
        ],
    )


def _criteria_missing() -> DomainError:
    return DomainError(
        status_code=412,
        reason_code="criteria_missing",
        message=(
            "the referenced spec revision declares no acceptance criteria; "
            "publish criteria or record an owner waiver"
        ),
    )


def _criteria_mismatch() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="criteria_mismatch",
        message=(
            "submission criteria must equal the criteria of the referenced "
            "spec revision"
        ),
    )


def _normalize_criteria(raw: list | None) -> list[dict] | None:
    """Validate and canonicalise a structured criteria list.

    ``None`` means the client did not declare criteria at all (a legacy
    revision). An explicit empty list means "no criteria" and is rejected at
    review time with ``412 criteria_missing`` unless an owner waives it.
    """

    if raw is None:
        return None
    if not isinstance(raw, list):
        raise DomainError(
            status_code=422,
            reason_code="invalid_criteria",
            message="criteria must be a list",
        )
    normalized: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria",
                message="each criterion must be an object",
            )
        key = str(item.get("key") or "").strip()
        title = str(item.get("title") or "").strip()
        if not key or len(key) > 64:
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria",
                message="criterion key must be 1..64 characters",
            )
        if key in seen:
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria",
                message=f"duplicate criterion key '{key}'",
            )
        if not title or len(title) > 200:
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria",
                message="criterion title must be 1..200 characters",
            )
        evidence_kind = str(item.get("evidence_kind") or "manual").strip()
        if not evidence_kind or len(evidence_kind) > 64:
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria",
                message="criterion evidence_kind must be 1..64 characters",
            )
        seen.add(key)
        normalized.append(
            {
                "key": key,
                "title": title,
                "required": bool(item.get("required", True)),
                "evidence_kind": evidence_kind,
            }
        )
    return normalized


def _submission_criteria_keys(raw) -> set[str]:
    if not isinstance(raw, list):
        raise _criteria_mismatch()
    keys: set[str] = set()
    for item in raw:
        if isinstance(item, str):
            key = item.strip()
        elif isinstance(item, dict):
            key = str(item.get("key") or "").strip()
        else:
            raise _criteria_mismatch()
        if not key or key in keys:
            raise _criteria_mismatch()
        keys.add(key)
    return keys


def _invalid_transition(message: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="invalid_transition",
        message=message,
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "invalid_transition",
                "message": message,
            }
        ],
    )


def _stale_version() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="stale_version",
        message=_message("stale_version"),
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": "stale_version",
                "message": _message("stale_version"),
            }
        ],
    )


def _audit(
    db: Session,
    *,
    action: str,
    result: str,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    target_type: str,
    target_id: uuid.UUID | str,
    request_id: str | None,
    ip: str | None,
    reason: str | None = None,
    details: dict | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor_id,
        target_type=target_type,
        target_id=str(target_id),
        project_id=project_id,
        reason=reason,
        request_id=request_id,
        ip=ip,
        details=details,
    )


def _enforce_policy(
    db: Session,
    *,
    action: str,
    actor: Participant,
    project_id: uuid.UUID,
    task: Task | None,
    audit_action: str,
    target_type: str,
    target_id: uuid.UUID | str,
    request_id: str | None,
    ip: str | None,
    membership: Membership | None = None,
    commit_denial: bool = True,
):
    result = evaluate(
        db,
        action=action,
        participant=actor,
        project_id=project_id,
        task=task,
        membership=membership,
    )
    if result.decision == "allow":
        return result
    _audit(
        db,
        action=audit_action,
        result="deny",
        actor_id=actor.id,
        project_id=project_id,
        target_type=target_type,
        target_id=target_id,
        request_id=request_id,
        ip=ip,
        reason=result.reason_code,
        details={"reasons": result.reasons},
    )
    if commit_denial:
        db.commit()
    status = (
        409
        if result.reason_code in (REASON_NOT_FEASIBLE, REASON_NEEDS_HUMAN_APPROVAL)
        or result.reason_code in ("task_dependencies_open", "spec_approval_required")
        or result.reason_code in STOP_REASON_CODES
        else 403
    )
    raise DomainError(
        status_code=status,
        reason_code=result.reason_code,
        message=_message(result.reason_code),
        reasons=result.reasons,
    )


def _load_task(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    lock: bool,
) -> tuple[Task, Membership]:
    stmt = select(Task).where(Task.id == task_id)
    if lock:
        # DOG-01.5 H1: a pre-loaded Task object must never serve a stale
        # version here — the locked read always refreshes the identity map.
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    task = db.execute(stmt).scalar_one_or_none()
    if task is None:
        raise _not_found()
    membership = active_membership(
        db,
        participant_id=actor.id,
        scope_kind="project",
        scope_id=task.project_id,
    )
    if membership is None:
        raise _not_found()
    task.effective_autonomy = effective_autonomy(db, task)
    return task, membership


def _record_event(
    db: Session,
    *,
    task: Task,
    from_state: str | None,
    to_state: str,
    command: str,
    actor_id: uuid.UUID,
    version_before: int,
    version_after: int,
    now: datetime,
    reason: str | None = None,
    spec_revision_id: uuid.UUID | None = None,
) -> TaskEvent:
    event = TaskEvent(
        id=uuid.uuid4(),
        task_id=task.id,
        from_state=from_state,
        to_state=to_state,
        command=command,
        actor_participant_id=actor_id,
        at=now,
        reason=(reason[:255] if reason else None),
        spec_revision_id=spec_revision_id,
        version_before=version_before,
        version_after=version_after,
    )
    db.add(event)
    db.flush()
    return event


def _release_active_assignments(
    db: Session, *, task_id: uuid.UUID, now: datetime
) -> None:
    db.execute(
        update(Assignment)
        .where(
            Assignment.task_id == task_id,
            Assignment.released_at.is_(None),
        )
        # DOG-01.5 R3: a released assignment never keeps a live-looking
        # claim lease.
        .values(
            released_at=now,
            claimed_at=None,
            lease_expires_at=None,
            claim_token_id=None,
            claim_spec_revision_id=None,
        )
    )


def _invalidate_active_approvals(
    db: Session, *, task_id: uuid.UUID, now: datetime, reason: str
) -> None:
    db.execute(
        update(Approval)
        .where(
            Approval.task_id == task_id,
            Approval.invalidated_at.is_(None),
        )
        .values(invalidated_at=now, invalidated_reason=reason)
    )


def require_project_access(
    db: Session, *, actor_id: uuid.UUID, project_id: uuid.UUID
) -> None:
    """Cheap membership gate that must run before idempotency lookup.

    An idempotent replay must not return a cached success after the caller has
    lost access; this check runs first and reports ``403 not_a_member`` while a
    missing project stays ``404``.
    """

    project = db.get(Project, project_id)
    if project is None:
        raise _not_found()
    membership = active_membership(
        db,
        participant_id=actor_id,
        scope_kind="project",
        scope_id=project_id,
    )
    if membership is None:
        raise DomainError(
            status_code=403,
            reason_code="not_a_member",
            message=_message("not_a_member"),
            reasons=[
                {
                    "check": "authorization",
                    "decision": "deny",
                    "reason_code": "not_a_member",
                    "message": _message("not_a_member"),
                }
            ],
        )


def team_roles(complexity: int) -> list[str]:
    # The current approval gate requires independent review even for L0.
    return ["manager", *(["architect"] if complexity == 3 else []), "coder",
            *(["reviewer"] if complexity >= 2 else [])]


def _team_snapshot(db, project_id, complexity, requested, *, complete=False):
    members = db.scalars(
        select(Membership).join(Participant, Participant.id == Membership.participant_id)
        .where(
            Membership.scope_kind == "project",
            Membership.scope_id == project_id,
            Membership.archived_at.is_(None),
            Membership.role.in_(("member", "admin", "owner")),
            Participant.archived_at.is_(None),
            Participant.stopped.is_(False),
        ).order_by(Membership.created_at, Membership.participant_id)
    ).all()
    if requested is None and complexity == 1 and not any(m.functions for m in members):
        return None  # Projects without a matrix retain the original command API.
    eligible = {str(m.participant_id): m.functions or [] for m in members}
    roles = team_roles(complexity)
    if requested and set(requested) - set(roles):
        raise _invalid_transition("unexpected task function")
    snapshot = {}
    for role in roles:
        excluded = snapshot.get("coder") if role == "reviewer" else None
        if requested is None:
            person = next((p for p, functions in eligible.items()
                           if role in functions and p != excluded), None)
        else:
            person = str(requested[role]) if requested.get(role) else None
        if person and (person not in eligible or person == excluded):
            raise _invalid_transition(f"invalid or conflicting assignment: {role}")
        if complete and not person:
            raise _invalid_transition(f"missing assignment: {role}")
        snapshot[role] = person
    return snapshot


def create_task(
    db: Session,
    *,
    actor: Participant,
    project_id: uuid.UUID,
    title: str,
    description: str | None,
    risk: str,
    autonomy: str,
    formality: str,
    now: datetime,
    team: dict | None = None,
    complexity: int = 1,
    priority: str = "normal",
    acceptance_criteria: str | None = None,
    request_id: str | None = None,
    ip: str | None = None,
    commit_denial: bool = True,
    direction_id: uuid.UUID | None = None,
    parent_task_id: uuid.UUID | None = None,
    linked_task_id: uuid.UUID | None = None,
    link_kind: str | None = None,
    spec_workflow: bool = False,
    management_origin: dict | None = None,
) -> Task:
    project = db.get(Project, project_id)
    membership = (
        active_membership(
            db,
            participant_id=actor.id,
            scope_kind="project",
            scope_id=project_id,
        )
        if project is not None
        else None
    )
    if project is None:
        raise DomainError(
            status_code=404, reason_code="not_found", message="project not found"
        )
    _enforce_policy(
        db,
        action="create_task",
        actor=actor,
        project_id=project_id,
        task=None,
        audit_action="task.create",
        target_type="project",
        target_id=project_id,
        request_id=request_id,
        ip=ip,
        membership=membership,
        commit_denial=commit_denial,
    )
    if project.status == "archived":
        raise _invalid_transition("project is archived")

    from app.services.task_dependencies import lock_task_inventory

    from app.services import task_structure

    lock_task_inventory(db, project_id)
    task_id = uuid.uuid4()
    task_structure.check_placement(db, project_id, task_id, direction_id, parent_task_id)
    if linked_task_id is not None:
        task_structure.project_row(db, Task, project_id, linked_task_id)
    max_number = (
        db.execute(
            select(func.max(Task.number)).where(Task.project_id == project_id)
        ).scalar()
        or 0
    )

    policy = latest_policy(db, project_id)
    if policy and isinstance(policy.rules, dict):
        inherited = policy.rules.get("default_formality")
        if isinstance(inherited, str) and inherited in FORMALITY_ORDER and FORMALITY_ORDER[inherited] > FORMALITY_ORDER[formality]:
            formality = inherited
    task = Task(
        id=task_id,
        project_id=project_id,
        direction_id=direction_id,
        parent_task_id=parent_task_id,
        number=max_number + 1,
        complexity=complexity,
        priority=priority,
        acceptance_criteria=acceptance_criteria,
        team=_team_snapshot(db, project_id, complexity, team),
        title=title,
        description=description,
        state="idea",
        risk=risk,
        autonomy=autonomy,
        formality=formality,
        spec_state="empty" if spec_workflow else None,
        management_origin=management_origin,
        assignee_participant_id=None,
        version=1,
        created_by=actor.id,
        created_at=now,
        updated_at=now,
        done_at=None,
        archived_at=None,
    )
    db.add(task)
    db.flush()
    if linked_task_id is not None:
        task_structure.add_semantic_link(
            db, project_id, linked_task_id, task.id, link_kind, actor.id,
        )

    _record_event(
        db,
        task=task,
        from_state=None,
        to_state="idea",
        command="create",
        actor_id=actor.id,
        version_before=0,
        version_after=1,
        now=now,
    )
    _audit(
        db,
        action="task.create",
        details={
            "team": task.team,
            "direction_id": str(direction_id) if direction_id else None,
            "parent_task_id": str(parent_task_id) if parent_task_id else None,
            "linked_task_id": str(linked_task_id) if linked_task_id else None,
            "link_kind": link_kind,
        },
        result="allow",
        actor_id=actor.id,
        project_id=project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
    )
    record_event(
        db,
        aggregate_type="task",
        aggregate_id=task.id,
        event_type="task.created",
        project_id=project_id,
        payload={
            "task_id": str(task.id),
            "number": task.number,
            "state": task.state,
            "version": task.version,
            **({"proposal_id": management_origin["proposal_id"]} if management_origin else {}),
        },
        now=now,
    )
    db.flush()
    task.effective_autonomy = effective_autonomy(db, task)
    return task


def list_tasks(
    db: Session,
    *,
    actor: Participant,
    project_id: uuid.UUID,
    state: str | None,
) -> list[Task]:
    project = db.get(Project, project_id)
    membership = (
        active_membership(
            db,
            participant_id=actor.id,
            scope_kind="project",
            scope_id=project_id,
        )
        if project is not None
        else None
    )
    if project is None or membership is None:
        raise DomainError(
            status_code=404, reason_code="not_found", message="project not found"
        )
    stmt = select(Task).where(Task.project_id == project_id)
    if state is not None:
        stmt = stmt.where(Task.state == state)
    stmt = stmt.order_by(Task.number)
    tasks = list(db.execute(stmt).scalars())
    for item in tasks:
        item.effective_autonomy = effective_autonomy(db, item)
    return tasks


def get_task_for_actor(
    db: Session, *, actor: Participant, task_id: uuid.UUID
) -> tuple[Task, Membership]:
    return _load_task(db, actor=actor, task_id=task_id, lock=False)


def patch_task(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    expected_version: int,
    changes: dict,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Task:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    _enforce_policy(
        db,
        action="patch_task",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.patch",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    # H2: the authoritative read happens under the row lock, after the
    # stop/policy locks — a concurrent lifecycle change is either observed
    # here or refused by the version check.
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    if task.version != expected_version:
        raise _stale_version()
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")

    version_before = task.version
    previous_state = task.state
    previous_team = task.team
    if "team" in changes:
        if task.state == "done":
            raise _invalid_transition("completed task assignments are historical")
        snapshot = _team_snapshot(db, task.project_id, task.complexity, changes["team"])
        if snapshot != task.team:
            _enforce_policy(
                db, action="reopen" if task.state in ("in_progress", "in_review") else "start",
                actor=actor, project_id=task.project_id,
                task=task, audit_action="task.team", target_type="task",
                target_id=task.id, request_id=request_id, ip=ip, membership=membership,
            )
            if task.state in ("in_progress", "in_review"):
                _release_active_assignments(db, task_id=task.id, now=now)
                _invalidate_active_approvals(db, task_id=task.id, now=now, reason="team_changed")
                task.assignee_participant_id = None
                task.state = "planned"
            task.team = snapshot
            task.team_revision += 1
    for field in ("title", "description"):
        if field in changes and changes[field] is not None:
            setattr(task, field, changes[field])
    task.version = version_before + 1
    task.updated_at = now
    db.flush()
    if previous_team != task.team:
        record_event(db, aggregate_type="task", aggregate_id=task.id,
                     event_type="task.team_changed", project_id=task.project_id,
                     payload={"task_id": str(task.id), "version": task.version}, now=now)

    _record_event(
        db,
        task=task,
        from_state=previous_state,
        to_state=task.state,
        command="team_changed" if previous_team != task.team else "patch",
        actor_id=actor.id,
        version_before=version_before,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.patch",
        details={"before": previous_team, "after": task.team} if previous_team != task.team else None,
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
    )
    db.flush()
    task.effective_autonomy = effective_autonomy(db, task)
    return task


def change_profile(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    expected_version: int,
    changes: dict,
    reason: str | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Task:
    """Change risk/autonomy/formality separately from content edits.

    Tightening is a normal write; relaxing a requirement needs an explicit
    human administrator decision with a reason and is always audited.
    """

    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    _enforce_policy(
        db,
        action="change_profile",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.profile",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    # H2: authoritative read under the row lock, after the stop/policy locks.
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    if task.version != expected_version:
        raise _stale_version()
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")

    updated: dict[str, str] = {}
    relaxing = False
    for field in ("risk", "autonomy", "formality"):
        new_value = changes.get(field)
        if new_value is None:
            continue
        old_value = getattr(task, field)
        if new_value == old_value:
            continue
        if _relaxes(field, old_value, new_value):
            relaxing = True
        updated[field] = f"{old_value}->{new_value}"
    if not updated:
        raise DomainError(
            status_code=422,
            reason_code="no_changes",
            message="no profile field changes were requested",
        )

    if relaxing:
        if membership.role not in ("owner", "admin") or actor.kind != "human":
            _audit(
                db,
                action="task.profile.relaxed",
                result="deny",
                actor_id=actor.id,
                project_id=task.project_id,
                target_type="task",
                target_id=task.id,
                request_id=request_id,
                ip=ip,
                reason="insufficient_role",
            )
            db.commit()
            raise DomainError(
                status_code=403,
                reason_code="insufficient_role",
                message=(
                    "only a human project administrator may relax "
                    "risk, autonomy or formality"
                ),
            )
        if not reason:
            raise DomainError(
                status_code=422,
                reason_code="reason_required",
                message="relaxing a requirement requires an explicit reason",
            )

    version_before = task.version
    for field in ("risk", "autonomy", "formality"):
        if field in changes and changes[field] is not None:
            setattr(task, field, changes[field])
    task.version = version_before + 1
    task.updated_at = now
    db.flush()

    _invalidate_active_approvals(
        db, task_id=task.id, now=now, reason="profile_changed"
    )
    task.effective_autonomy = effective_autonomy(db, task)
    action = "task.profile.relaxed" if relaxing else "task.profile.tightened"
    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="profile",
        actor_id=actor.id,
        version_before=version_before,
        version_after=task.version,
        now=now,
        reason=reason,
    )
    _audit(
        db,
        action=action,
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"changes": updated},
    )
    record_event(
        db,
        aggregate_type="task",
        aggregate_id=task.id,
        event_type="task.profile.changed",
        project_id=task.project_id,
        payload={
            "task_id": str(task.id),
            "changes": updated,
            "effective_autonomy": task.effective_autonomy,
            "version": task.version,
        },
        now=now,
    )
    db.flush()
    return task


def _latest_submission_for_spec(
    db: Session, *, task_id: uuid.UUID, spec_revision_id: uuid.UUID
) -> Submission | None:
    return db.execute(
        select(Submission)
        .where(
            Submission.task_id == task_id,
            Submission.team_revision == select(Task.team_revision).where(Task.id == task_id).scalar_subquery(),
            Submission.spec_revision_id == spec_revision_id,
        )
        .order_by(Submission.created_at.desc(), Submission.id.desc())
        .limit(1)
    ).scalar_one_or_none()


def _evidence_conflict(reason_code: str, message: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code=reason_code,
        message=message,
        reasons=[
            {
                "check": "feasibility",
                "decision": "deny",
                "reason_code": reason_code,
                "message": message,
            }
        ],
    )


def _check_evidence_gate(
    db: Session, *, task: Task, submission: Submission
) -> None:
    """Require passed evidence for the criteria of the referenced spec revision.

    The criteria set is read from the append-only ``spec_revision`` the
    submission points at; the submission payload cannot widen or narrow it.
    Evidence must be bound to this exact submission and criterion; rows for
    another submission are stale and cannot be reused. A resolution row
    supersedes the evidence it names instead of deleting history.
    """

    payload = submission.payload if isinstance(submission.payload, dict) else {}
    spec = db.get(SpecRevision, submission.spec_revision_id)
    criteria = (
        spec.criteria
        if spec is not None and isinstance(spec.criteria, list)
        else []
    )
    if not criteria:
        waiver = payload.get("criteria_waiver")
        if (
            isinstance(waiver, dict)
            and waiver.get("reason")
            and waiver.get("participant_id")
        ):
            has_evidence = db.execute(
                select(Evidence.id)
                .where(
                    Evidence.task_id == task.id,
                    Evidence.submission_id == submission.id,
                )
                .limit(1)
            ).first()
            if has_evidence is None:
                raise _invalid_transition("submit_review requires evidence")
            return
        raise _criteria_missing()

    required = [
        item
        for item in criteria
        if isinstance(item, dict) and item.get("required", True)
    ]
    for criterion in required:
        key = str(criterion.get("key"))
        rows = list(
            db.execute(
                select(Evidence).where(
                    Evidence.task_id == task.id,
                    Evidence.criterion == key,
                )
            ).scalars()
        )
        superseded = {
            row.supersedes_id for row in rows if row.supersedes_id is not None
        }
        current = [
            row
            for row in rows
            if row.submission_id == submission.id and row.id not in superseded
        ]
        if not current:
            if rows:
                raise _evidence_conflict(
                    "evidence_stale",
                    f"evidence for '{key}' belongs to another submission",
                )
            raise _evidence_conflict(
                "evidence_required",
                f"missing evidence for criterion '{key}'",
            )
        kind = criterion.get("evidence_kind")
        if kind in TRUSTED_EVIDENCE_SOURCES:
            from app.services.github import submission_head_sha

            head = (submission_head_sha(submission) or "").lower()
            current = [
                row for row in current if kind == "ci" and row.server_attested
                and row.source_ref == head and re.fullmatch(r"[a-f0-9]{40}", head)
            ]
            if not current:
                raise _evidence_conflict(
                    "evidence_unverified",
                    f"criterion '{key}' requires server-verified evidence",
                )
        if any(row.status != "passed" for row in current):
            raise _evidence_conflict(
                "evidence_failed",
                f"evidence for '{key}' did not pass",
            )


def _check_unresolved_reviews(
    db: Session, *, task: Task, submission: Submission
) -> None:
    unresolved = db.execute(
        select(Review.id)
        .outerjoin(
            ReviewResolution,
            ReviewResolution.review_id == Review.id,
        )
        .where(
            Review.submission_id == submission.id,
            Review.verdict.in_(("request_changes", "reject")),
            ReviewResolution.id.is_(None),
        )
        .limit(1)
    ).first()
    if unresolved is not None:
        raise _evidence_conflict(
            "unresolved_review",
            "a blocking review must be explicitly resolved before acceptance",
        )


def independent_approving_review(db, task, submission, review_id=None):
    from app.services.result_review import assigned_reviewer

    executor_id = submission.executor_participant_id or submission.created_by
    selected = assigned_reviewer(db, task, submission.id)
    reviewer_id = selected or (task.team or {}).get("reviewer")
    query = (
        select(Review.id)
        .join(Membership, Membership.participant_id == Review.reviewer_participant_id)
        .join(Participant, Participant.id == Membership.participant_id)
        .where(
            Review.submission_id == submission.id,
            Review.verdict == "approve",
            Membership.scope_kind == "project",
            Membership.scope_id == task.project_id,
            Membership.role != "viewer",
            Membership.archived_at.is_(None),
            Participant.archived_at.is_(None),
            Participant.stopped.is_(False),
            Review.reviewer_participant_id.notin_([submission.created_by, executor_id]),
        )
    )
    if reviewer_id:
        query = query.where(Review.reviewer_participant_id == uuid.UUID(str(reviewer_id)))
    if review_id is not None:
        query = query.where(Review.id == review_id)
    return db.scalar(query.order_by(Review.created_at.desc(), Review.id.desc()).limit(1))


def _policy_rules(db: Session, project_id: uuid.UUID) -> dict:
    from app.models.project_policy import ProjectPolicy

    rules = db.execute(
        select(ProjectPolicy.rules)
        .where(ProjectPolicy.project_id == project_id)
        .order_by(ProjectPolicy.version.desc())
        .limit(1)
    ).scalar_one_or_none()
    return rules if isinstance(rules, dict) else {}


def _has_alternative_evidence(
    db: Session, submission: Submission
) -> Evidence | None:
    from app.api.v1.serializers import ALTERNATIVE_EVIDENCE_KINDS

    executor = submission.executor_participant_id or submission.created_by
    return db.execute(
        select(Evidence)
        .where(
            Evidence.submission_id == submission.id,
            Evidence.status == "passed",
            Evidence.source_kind.in_(tuple(ALTERNATIVE_EVIDENCE_KINDS)),
            Evidence.created_by != executor,
        )
        .order_by(Evidence.created_at.desc(), Evidence.id.desc())
        .limit(1)
    ).scalar_one_or_none()


def _require_publication(
    db: Session, task: Task, submission: Submission
) -> None:
    """Block ``approve`` until a verified publication for *this* submission.

    The gate applies when the project has a repository binding (current or
    historical) or any publication row, and the project policy has not opted
    out. The confirmed publication must belong to the submission being approved
    and cover the same reviewed commit; a stale or claimed row never releases
    the gate.
    """

    from app.services.github import failed_check_names, submission_head_sha, require_same_repository

    if submission.repository_snapshot:
        require_same_repository(db.scalar(select(RepositoryBinding).where(
            RepositoryBinding.project_id == task.project_id
        )), submission.repository_snapshot)

    rules = _policy_rules(db, task.project_id)
    if rules.get("require_publication") is False:
        return

    has_binding = db.execute(
        select(RepositoryBinding.id)
        .where(RepositoryBinding.project_id == task.project_id)
        .limit(1)
    ).first()
    any_publication = db.execute(
        select(Publication.id)
        .where(Publication.task_id == task.id)
        .limit(1)
    ).first()
    if has_binding is None and any_publication is None:
        return

    publication = db.execute(
        select(Publication)
        .where(
            Publication.task_id == task.id,
            Publication.state == "confirmed",
        )
        .order_by(Publication.confirmed_at.desc(), Publication.id.desc())
        .limit(1)
    ).scalar_one_or_none()

    declared = submission_head_sha(submission)
    stale = (
        publication is None
        or publication.submission_id != submission.id
        or (
            declared is not None
            and (publication.reviewed_head_sha or publication.head_sha)
            != declared
        )
    )
    if stale:
        raise DomainError(
            status_code=409,
            reason_code="publication_required",
            message="approve requires a confirmed publication for this submission",
            reasons=[
                {
                    "check": "publication",
                    "decision": "deny",
                    "reason_code": (
                        "publication_stale"
                        if publication is not None
                        else "publication_required"
                    ),
                    "message": (
                        "the confirmed publication does not cover the current "
                        "reviewed commit"
                        if publication is not None
                        else "no merge has been confirmed for this submission"
                    ),
                }
            ],
        )

    if publication.checks_state == "failure":
        raise DomainError(
            status_code=409,
            reason_code="checks_failed",
            message="approve is blocked because CI checks failed",
            reasons=[
                {
                    "check": "checks",
                    "decision": "deny",
                    "reason_code": "checks_failed",
                    "message": name,
                }
                for name in (failed_check_names(db, publication) or ["checks"])
            ],
        )

    if publication.checks_state != "success":
        allow_evidence = bool(
            rules.get("publication_allow_manual_evidence", False)
        )
        if not allow_evidence or _has_alternative_evidence(
            db, submission
        ) is None:
            raise DomainError(
                status_code=409,
                reason_code="checks_not_verified",
                message=(
                    "approve is blocked until GitHub checks are verified or "
                    "independent alternative evidence is recorded"
                ),
                reasons=[
                    {
                        "check": "checks",
                        "decision": "deny",
                        "reason_code": "checks_not_verified",
                        "message": f"checks are {publication.checks_state}",
                    }
                ],
            )


def run_command(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    command: str,
    expected_version: int,
    assignee_participant_id: uuid.UUID | None,
    reason: str | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Task:
    if command not in COMMANDS:
        raise DomainError(
            status_code=422,
            reason_code="invalid_command",
            message=f"unknown command '{command}'",
        )

    if command == "start":
        # Review #3 / DOG-01.5 H1+H2: canonical lock order for `start` is
        # installation -> project -> Colleague -> Task -> Assignment. The
        # implicit executor is derived from a column-only pre-read (a full
        # ORM load here would pin a stale object in the identity map), the
        # stop/policy locks are taken before the colleague row, the colleague
        # row before the task row, and the task is re-read under the locks.
        candidate = assignee_participant_id
        if candidate is None:
            team = db.execute(
                select(Task.team).where(Task.id == task_id)
            ).scalar_one_or_none()
            if team:
                coder = team.get("coder")
                if coder:
                    try:
                        candidate = uuid.UUID(str(coder))
                    except (TypeError, ValueError):
                        candidate = None

    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    _enforce_policy(
        db,
        action=command,
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action=f"task.command.{command}",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if command == "start" and candidate is not None:
        from app.models.gateway import Colleague

        db.execute(
            select(Colleague)
            .where(Colleague.participant_id == candidate)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalar_one_or_none()
    # The locked re-read below is authoritative: whatever happened between
    # the pre-read and the locks is either observed here or refused.
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    if task.version != expected_version:
        raise _stale_version()
    if command == "start":
        # H1: the implicit executor was chosen from the pre-lock team. Under
        # the locks it must still match the fresh task and the locked
        # colleague; any drift is the contract version conflict, never a
        # silently accepted stale start.
        fresh_coder: uuid.UUID | None = None
        if task.team:
            raw = task.team.get("coder")
            if raw:
                try:
                    fresh_coder = uuid.UUID(str(raw))
                except (TypeError, ValueError):
                    fresh_coder = None
        if assignee_participant_id is None:
            if fresh_coder is None:
                candidate = None
            elif candidate != fresh_coder:
                raise _stale_version()
            else:
                candidate = fresh_coder

    if command == "archive":
        if task.archived_at is not None:
            raise _invalid_transition("task is already archived")
        version_before = task.version
        _release_active_assignments(db, task_id=task.id, now=now)
        task.assignee_participant_id = None
        task.archived_at = now
        task.updated_at = now
        task.version = version_before + 1
        task.state = task.state
        db.flush()
        _record_event(
            db,
            task=task,
            from_state=task.state,
            to_state=task.state,
            command="archive",
            actor_id=actor.id,
            version_before=version_before,
            version_after=task.version,
            now=now,
            reason=reason,
        )
        _audit(
            db,
            action="task.command.archive",
            result="allow",
            actor_id=actor.id,
            project_id=task.project_id,
            target_type="task",
            target_id=task.id,
            request_id=request_id,
            ip=ip,
        )
        record_event(
            db,
            aggregate_type="task",
            aggregate_id=task.id,
            event_type="task.command",
            project_id=task.project_id,
            payload={
                "task_id": str(task.id),
                "command": "archive",
                "from_state": task.state,
                "to_state": task.state,
                "version": task.version,
            },
            now=now,
        )
        db.flush()
        return task

    if task.archived_at is not None:
        raise _invalid_transition("task is archived")

    allowed_from = TRANSITIONS[command]
    if task.state not in allowed_from:
        raise _invalid_transition(
            f"command '{command}' is not allowed from state '{task.state}'"
        )
    from_state = task.state
    new_state = allowed_from[from_state]
    version_before = task.version

    if task.team is not None and command in ("start", "submit_review", "approve"):
        _team_snapshot(db, task.project_id, task.complexity, task.team, complete=True)
        if command == "start":
            coder = uuid.UUID(task.team["coder"])
            if assignee_participant_id not in (None, coder):
                raise _invalid_transition("change the task team before changing the coder")
            assignee_participant_id = coder

    if command == "start":
        if task.spec_state is not None and task.approved_spec_revision_id is None:
            raise _evidence_conflict("spec_approval_required", "approve a specification before starting")
        if assignee_participant_id is None:
            raise DomainError(
                status_code=422,
                reason_code="invalid_assignee",
                message="start requires assignee_participant_id",
            )
        assignee = db.get(Participant, assignee_participant_id)
        assignee_membership = (
            active_membership(
                db,
                participant_id=assignee_participant_id,
                scope_kind="project",
                scope_id=task.project_id,
            )
            if assignee is not None
            else None
        )
        if (
            assignee is None
            or assignee.archived_at is not None
            or assignee.stopped
            or assignee_membership is None
            or assignee_membership.role == "viewer"
        ):
            raise DomainError(
                status_code=422,
                reason_code="invalid_assignee",
                message="assignee must be an active member of the project",
            )
        # DOG-01: a disabled or archived colleague never receives a new
        # assignment (previously `start` created one the harness could not
        # claim).
        colleague_lifecycle.require_assignable(db, assignee_participant_id)
        _release_active_assignments(db, task_id=task.id, now=now)
        db.add(
            Assignment(
                id=uuid.uuid4(),
                task_id=task.id,
                participant_id=assignee_participant_id,
                role="assignee",
                assigned_by=actor.id,
                assigned_at=now,
                released_at=None,
            )
        )
        task.assignee_participant_id = assignee_participant_id
        task.done_at = None
    elif command == "submit_review":
        spec = execution_revision(db, task.id)
        if spec is None:
            raise _invalid_transition(
                "submit_review requires at least one spec revision"
            )
        submission = _latest_submission_for_spec(
            db, task_id=task.id, spec_revision_id=spec.id
        )
        if submission is None:
            raise _invalid_transition(
                "submit_review requires a submission for the latest spec revision"
            )
        _check_evidence_gate(db, task=task, submission=submission)
    elif command == "approve":
        spec = execution_revision(db, task.id)
        if spec is None:
            raise _invalid_transition(
                "approve requires at least one spec revision"
            )
        submission = _latest_submission_for_spec(
            db, task_id=task.id, spec_revision_id=spec.id
        )
        if submission is None:
            raise _invalid_transition(
                "approve requires a submission for the latest spec revision"
            )
        _check_evidence_gate(db, task=task, submission=submission)
        _check_unresolved_reviews(db, task=task, submission=submission)
        if independent_approving_review(db, task, submission) is None:
            raise _invalid_transition(
                "approve requires an independent approving review"
            )
        _require_publication(db, task, submission)
        if task.spec_state is not None:
            from app.services.result_acceptance import active_decision

            if active_decision(db, task.id, submission.id) is None:
                raise _evidence_conflict("result_acceptance_required", "accept this result before closing the task")
        task.done_at = now
    elif command == "request_changes":
        from app.services.result_acceptance import SUBJECT_KIND

        db.execute(update(Approval).where(
            Approval.task_id == task.id,
            Approval.subject_kind == SUBJECT_KIND,
            Approval.invalidated_at.is_(None),
        ).values(invalidated_at=now, invalidated_reason="changes_requested"))
        db.execute(update(Assignment).where(
            Assignment.task_id == task.id,
            Assignment.released_at.is_(None),
        ).values(work_started_at=None))
        task.done_at = None
    elif command == "reopen":
        _release_active_assignments(db, task_id=task.id, now=now)
        task.assignee_participant_id = None
        task.done_at = None

    task.state = new_state
    task.updated_at = now
    task.version = version_before + 1
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=from_state,
        to_state=new_state,
        command=command,
        actor_id=actor.id,
        version_before=version_before,
        version_after=task.version,
        now=now,
        reason=reason,
    )
    _audit(
        db,
        action=f"task.command.{command}",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
    )
    record_event(
        db,
        aggregate_type="task",
        aggregate_id=task.id,
        event_type="task.command",
        project_id=task.project_id,
        payload={
            "task_id": str(task.id),
            "command": command,
            "from_state": from_state,
            "to_state": new_state,
            "version": task.version,
        },
        now=now,
    )
    db.flush()
    return task


def list_spec_revisions(
    db: Session, *, actor: Participant, task_id: uuid.UUID
) -> list[SpecRevision]:
    task, _membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    return list(
        db.execute(
            select(SpecRevision)
            .where(SpecRevision.task_id == task.id)
            .order_by(SpecRevision.number)
        ).scalars()
    )


def list_submissions(
    db: Session, *, actor: Participant, task_id: uuid.UUID
) -> list[Submission]:
    task, _membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    return list(
        db.execute(
            select(Submission)
            .where(Submission.task_id == task.id)
            .order_by(Submission.created_at, Submission.id)
        ).scalars()
    )


def evidence_by_submission(
    db: Session, *, task_id: uuid.UUID, submissions: list[Submission]
) -> dict[uuid.UUID, list[Evidence]]:
    grouped = {s.id: [] for s in submissions if s.task_id == task_id}
    if grouped:
        rows = db.scalars(
            select(Evidence)
            .where(Evidence.task_id == task_id, Evidence.submission_id.in_(grouped.keys()))
            .order_by(Evidence.created_at, Evidence.id)
        )
        for row in rows:
            grouped[row.submission_id].append(row)
    return grouped


def create_spec_revision(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    body: str,
    expected_version: int,
    now: datetime,
    criteria: list[dict] | None = None,
    request_id: str | None = None,
    ip: str | None = None,
    commit_denial: bool = True,
    use_spec_workflow: bool = False,
    management_origin: dict | None = None,
    author_id: uuid.UUID | None = None,
) -> SpecRevision:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    _enforce_policy(
        db,
        action="spec_revision",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.spec_revision",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
        commit_denial=commit_denial,
    )
    # H2: authoritative read under the row lock, after the stop/policy locks.
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    if task.version != expected_version:
        raise _stale_version()
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")
    if use_spec_workflow and task.spec_state is None:
        if task.state not in ("idea", "planned"):
            raise _invalid_transition("enable specification approval before assignment")
        project = db.get(Project, task.project_id, populate_existing=True)
        if membership.role != "owner" or project.owner_participant_id != actor.id or actor.kind != "human":
            raise DomainError(status_code=403, reason_code="management_owner_required",
                              message="only the project owner may enable specification approval")
        if criteria is None:
            old_revision = execution_revision(db, task.id)
            criteria = old_revision.criteria if old_revision else None
        task.spec_state = "empty"

    managed = task.spec_state is not None
    if managed and not body.strip():
        raise DomainError(status_code=422, reason_code="invalid_spec", message="the specification is empty")
    if managed and criteria is None and task.working_spec_revision_id:
        criteria = db.get(SpecRevision, task.working_spec_revision_id).criteria

    max_number = (
        db.execute(
            select(func.max(SpecRevision.number)).where(
                SpecRevision.task_id == task.id
            )
        ).scalar()
        or 0
    )
    revision = SpecRevision(
        id=uuid.uuid4(),
        task_id=task.id,
        number=max_number + 1,
        body=body,
        criteria=_normalize_criteria(criteria),
        created_by=author_id or actor.id,
        created_at=now,
        management_origin=management_origin,
    )
    db.add(revision)

    from_state = task.state
    if managed:
        db.flush()
        task.working_spec_revision_id = revision.id
        task.spec_state = "draft"
    else:
        if task.state in ("in_review", "done"):
            task.state = "in_progress"
        _invalidate_active_approvals(db, task_id=task.id, now=now, reason="spec_changed")
    version_before = task.version
    task.version = version_before + 1
    task.updated_at = now
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=from_state,
        to_state=task.state,
        command="spec_revision",
        actor_id=actor.id,
        version_before=version_before,
        version_after=task.version,
        now=now,
        spec_revision_id=revision.id,
    )
    _audit(
        db,
        action="task.spec_revision",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"spec_revision": revision.number},
    )
    if managed:
        _notify_spec(db, task, revision.id, "task.spec_saved", now)
    db.flush()
    return revision


def _notify_spec(db, task, revision_id, event_type, now, *, decision_id=None):
    payload = {"task_id": str(task.id), "spec_revision_id": str(revision_id), "version": task.version}
    if decision_id is not None:
        payload["decision_id"] = str(decision_id)
    record_event(db, aggregate_type="task", aggregate_id=task.id, event_type=event_type,
                 project_id=task.project_id, payload=payload, now=now)


def decide_spec_revision(db, *, actor, task_id, revision_id, expected_version, decision, reason, now,
                         request_id=None, ip=None):
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    _enforce_policy(db, action="spec_decision", actor=actor, project_id=task.project_id,
                    task=task, audit_action="task.spec_decision", target_type="task", target_id=task.id,
                    request_id=request_id, ip=ip, membership=membership)
    project = db.get(Project, task.project_id, populate_existing=True, with_for_update=True)
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    if project.owner_participant_id != actor.id or actor.kind != "human" or membership.role != "owner":
        raise DomainError(status_code=403, reason_code="management_owner_required",
                          message="only the project owner may decide on a specification")
    if task.version != expected_version:
        raise _stale_version()
    if task.archived_at is not None or project.status != "active":
        raise _invalid_transition("the task or project is inactive")
    if task.working_spec_revision_id != revision_id or task.spec_state not in ("draft", "discussing", "returned"):
        raise _evidence_conflict("stale_spec", "reload the working revision before deciding")
    status = {"discuss": "discussing", "return": "returned", "approve": "approved"}[decision]
    if status == task.spec_state:
        return task

    before = task.state
    if decision == "approve":
        task.approved_spec_revision_id = revision_id
        if task.state == "in_review":
            task.state = "in_progress"
        _invalidate_active_approvals(db, task_id=task.id, now=now, reason="spec_changed")
    task.spec_state = status
    task.version += 1
    task.updated_at = now
    event_type = {"discuss": "task.spec_discussing", "return": "task.spec_returned",
                  "approve": "task.spec_approved"}[decision]
    event = _record_event(db, task=task, from_state=before, to_state=task.state,
                          command=event_type.removeprefix("task."), actor_id=actor.id,
                          version_before=task.version - 1, version_after=task.version,
                          now=now, reason=reason, spec_revision_id=revision_id)
    _notify_spec(db, task, revision_id, event_type, now, decision_id=event.id)
    _audit(db, action=event_type, result="allow", actor_id=actor.id, project_id=task.project_id,
           target_type="task", target_id=task.id, request_id=request_id, ip=ip,
           details={"spec_revision_id": str(revision_id), "decision_id": str(event.id)})
    return task


def create_submission(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    summary: str,
    payload: dict,
    now: datetime,
    on_behalf_of: uuid.UUID | None = None,
    spec_revision_id: uuid.UUID | None = None,
    repository_snapshot: dict | None = None,
    external_run: bool = False,
    run_started_at: datetime | None = None,
    request_id: str | None = None,
    ip: str | None = None,
) -> Submission:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="create_submission",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.submission",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")
    if task.state != "in_progress":
        raise _invalid_transition("submission requires the in_progress state")
    spec = execution_revision(db, task.id)
    if spec is None:
        raise _invalid_transition("submission requires at least one spec revision")
    if spec_revision_id is not None:
        pinned = db.get(SpecRevision, spec_revision_id)
        if pinned is None or pinned.task_id != task.id:
            raise DomainError(
                status_code=404,
                reason_code="not_found",
                message="spec revision not found",
            )
        if pinned.id != spec.id:
            raise _evidence_conflict(
                "stale_spec",
                "a newer spec revision exists; review it before submitting",
            )

    spec_criteria = spec.criteria if isinstance(spec.criteria, list) else []
    report = payload.get("report_markdown")
    if report is not None and (not isinstance(report, str) or len(report) > 30000):
        raise DomainError(status_code=422, reason_code="invalid_report",
                          message="report_markdown must be text of at most 30000 characters")
    provided = payload.get("criteria") if isinstance(payload, dict) else None
    if provided is not None:
        expected_keys = {
            str(item.get("key"))
            for item in spec_criteria
            if isinstance(item, dict) and item.get("key")
        }
        if _submission_criteria_keys(provided) != expected_keys:
            raise _criteria_mismatch()

    if isinstance(payload, dict) and "criteria_waiver" in payload:
        waiver = payload.get("criteria_waiver")
        reason = (
            str(waiver.get("reason") or "").strip()
            if isinstance(waiver, dict)
            else ""
        )
        if spec_criteria:
            raise DomainError(
                status_code=422,
                reason_code="criteria_waiver_not_applicable",
                message="a spec revision with criteria cannot be waived",
            )
        if not reason:
            raise DomainError(
                status_code=422,
                reason_code="invalid_criteria_waiver",
                message="a criteria waiver requires a reason",
            )
        if membership is None or membership.role != "owner":
            _audit(
                db,
                action="task.submission.waiver",
                result="deny",
                actor_id=actor.id,
                project_id=task.project_id,
                target_type="task",
                target_id=task.id,
                request_id=request_id,
                ip=ip,
                reason="insufficient_role",
            )
            db.commit()
            raise DomainError(
                status_code=403,
                reason_code="criteria_waiver_forbidden",
                message="only the project owner may waive criteria",
            )
        payload = {
            **payload,
            "criteria_waiver": {
                "reason": reason,
                "participant_id": str(actor.id),
            },
        }

    assignment = db.execute(
        select(Assignment)
        .where(
            Assignment.task_id == task.id,
            Assignment.released_at.is_(None),
        )
        .limit(1)
    ).scalar_one_or_none()
    if assignment is None:
        raise _evidence_conflict(
            "not_assigned",
            "a submission requires an active assignment",
        )

    if task.team is not None:
        _team_snapshot(db, task.project_id, task.complexity, task.team, complete=True)
    executor_id = assignment.participant_id
    is_admin = membership.role in ADMIN_ROLES
    delegated_to: uuid.UUID | None
    if actor.id == executor_id:
        delegated_to = None
        if on_behalf_of is not None and on_behalf_of != executor_id:
            raise DomainError(
                status_code=422,
                reason_code="invalid_on_behalf_of",
                message="a submission on behalf must target the executor",
            )
    elif is_admin:
        if on_behalf_of != executor_id:
            raise DomainError(
                status_code=422,
                reason_code="on_behalf_of_required",
                message=(
                    "an administrator submitting for another executor "
                    "must pass on_behalf_of"
                ),
            )
        delegated_to = executor_id
    else:
        raise DomainError(
            status_code=403,
            reason_code="not_executor",
            message="only the assigned executor may submit this work",
        )

    run = Run(
        id=uuid.uuid4(),
        task_id=task.id,
        assignment_id=assignment.id if assignment is not None else None,
        kind="external" if external_run else "manual",
        started_at=run_started_at or now,
        finished_at=now,
        outcome="submitted",
        notes=None,
        external_ref=None,
    )
    db.add(run)
    db.flush()

    submission = Submission(
        team_revision=task.team_revision,
        id=uuid.uuid4(),
        task_id=task.id,
        run_id=run.id,
        spec_revision_id=spec.id,
        summary=summary,
        repository_snapshot=repository_snapshot,
        payload=payload,
        created_by=actor.id,
        executor_participant_id=executor_id,
        on_behalf_of=delegated_to,
        created_at=now,
    )
    db.add(submission)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="submission",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.submission",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"submission": str(submission.id)},
    )
    record_event(db, aggregate_type="task", aggregate_id=task.id,
                 event_type="task.submission_created", project_id=task.project_id,
                 payload={"task_id": str(task.id)}, now=now)
    db.flush()
    return submission


def create_review(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    verdict: str,
    comment: str | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Review:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="create_review",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.review",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    submission = db.get(Submission, submission_id)
    if submission is None or submission.task_id != task.id:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="submission not found",
        )
    if submission.team_revision != task.team_revision:
        raise _invalid_transition("submission belongs to an earlier team")
    from app.services.result_review import assigned_reviewer

    assigned = assigned_reviewer(db, task, submission.id)
    if assigned is not None and actor.id != assigned:
        raise DomainError(status_code=403, reason_code="reviewer_required",
                          message="this submission has an assigned reviewer")
    executor_id = submission.executor_participant_id or submission.created_by
    if actor.id in {submission.created_by, executor_id}:
        _audit(
            db,
            action="task.review",
            result="deny",
            actor_id=actor.id,
            project_id=task.project_id,
            target_type="task",
            target_id=task.id,
            request_id=request_id,
            ip=ip,
            reason="independent_review_required",
        )
        db.commit()
        raise DomainError(
            status_code=403,
            reason_code="policy_denied",
            message="a submission author cannot review their own submission",
            reasons=[
                {
                    "check": "policy",
                    "decision": "deny",
                    "reason_code": "policy_denied",
                    "message": "independent review required",
                }
            ],
        )

    review = Review(
        id=uuid.uuid4(),
        submission_id=submission.id,
        reviewer_participant_id=actor.id,
        verdict=verdict,
        comment=comment,
        created_at=now,
    )
    db.add(review)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="review",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.review",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"review": str(review.id), "verdict": verdict},
    )
    record_event(db, aggregate_type="task", aggregate_id=task.id,
                 event_type="task.review_created", project_id=task.project_id,
                 payload={"task_id": str(task.id)}, now=now)
    db.flush()
    return review


def resolve_review(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    review_id: uuid.UUID,
    comment: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> ReviewResolution:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="resolve_review",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.review.resolve",
        target_type="review",
        target_id=review_id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if not comment or not comment.strip():
        raise DomainError(
            status_code=422,
            reason_code="comment_required",
            message="resolving a review requires an explanatory comment",
        )
    review = db.get(Review, review_id)
    submission = (
        db.get(Submission, review.submission_id)
        if review is not None
        else None
    )
    if submission is None or submission.task_id != task.id:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="review not found",
        )
    if review.verdict == "approve":
        raise _evidence_conflict(
            "invalid_resolution",
            "an approving review cannot be resolved as a blocking remark",
        )
    existing = db.execute(
        select(ReviewResolution.id)
        .where(ReviewResolution.review_id == review.id)
        .limit(1)
    ).first()
    if existing is not None:
        raise _evidence_conflict(
            "already_resolved", "the review is already resolved"
        )

    resolution = ReviewResolution(
        id=uuid.uuid4(),
        review_id=review.id,
        task_id=task.id,
        resolved_by=actor.id,
        comment=comment,
        created_at=now,
    )
    db.add(resolution)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="review_resolution",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.review.resolve",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="review",
        target_id=review.id,
        request_id=request_id,
        ip=ip,
        details={"verdict": review.verdict},
    )
    db.flush()
    return resolution


def create_approval(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    kind: str,
    decision: str,
    comment: str | None,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Approval:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="create_approval",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.approval",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if kind == "risk" and actor.kind != "human":
        _audit(
            db,
            action="task.approval",
            result="deny",
            actor_id=actor.id,
            project_id=task.project_id,
            target_type="task",
            target_id=task.id,
            request_id=request_id,
            ip=ip,
            reason="human_only",
        )
        db.commit()
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a human participant may grant a risk approval",
        )

    db.execute(
        update(Approval)
        .where(
            Approval.task_id == task.id,
            Approval.kind == kind,
            Approval.subject_kind == "task_profile",
            Approval.invalidated_at.is_(None),
        )
        .values(invalidated_at=now, invalidated_reason="superseded")
    )
    approval = Approval(
        id=uuid.uuid4(),
        task_id=task.id,
        kind=kind,
        approver_participant_id=actor.id,
        decision=decision,
        comment=comment,
        created_at=now,
        invalidated_at=None,
        invalidated_reason=None,
        subject_kind="task_profile",
        subject_snapshot=task_subject_snapshot(db, task),
        expires_at=None,
    )
    db.add(approval)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="approval",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.approval",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"approval": str(approval.id), "kind": kind, "decision": decision},
    )
    db.flush()
    return approval


def create_evidence(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    kind: str,
    uri_or_text: str,
    hash_value: str | None,
    now: datetime,
    submission_id: uuid.UUID | None = None,
    criterion: str | None = None,
    status: str = "not_run",
    source_kind: str = "manual",
    source_ref: str | None = None,
    verify_ci_settings: Settings | None = None,
    github_transport=None,
    request_id: str | None = None,
    ip: str | None = None,
) -> Evidence:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="create_evidence",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.evidence",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")
    if status not in EVIDENCE_STATUSES:
        raise DomainError(
            status_code=422,
            reason_code="invalid_evidence_status",
            message="evidence status must be passed, failed or not_run",
        )
    submission = None
    if submission_id is not None:
        submission = db.get(Submission, submission_id)
        if submission is None or submission.task_id != task.id:
            raise DomainError(
                status_code=404,
                reason_code="not_found",
                message="submission not found",
            )

    previous_id = None
    if source_kind in TRUSTED_EVIDENCE_SOURCES | {"github_checks", "resolution"}:
        raise DomainError(status_code=422, reason_code="reserved_evidence_source",
                          message="this evidence source is reserved for the server")
    if verify_ci_settings is not None:
        from app.services import github

        spec = execution_revision(db, task.id)
        if (submission is None or spec is None or submission.spec_revision_id != spec.id
                or not any(c["key"] == criterion and c.get("evidence_kind") == "ci"
                           for c in spec.criteria or [])):
            raise _evidence_conflict("invalid_ci_criterion", "select a current CI criterion")
        payload = submission.payload if isinstance(submission.payload, dict) else {}
        head = payload.get("head_sha") or payload.get("head")
        if not isinstance(head, str) or not re.fullmatch(r"[a-fA-F0-9]{40}", head):
            raise _evidence_conflict("full_sha_required", "a full commit SHA is required")
        binding = db.scalar(select(RepositoryBinding).where(
            RepositoryBinding.project_id == task.project_id, RepositoryBinding.is_enabled
        ).with_for_update(read=True))
        if not binding:
            raise _evidence_conflict("repository_not_bound", "no active repository")
        github.require_same_repository(binding, submission.repository_snapshot)
        source_ref = head.lower()
        result = github.checks(db, binding, source_ref, settings=verify_ci_settings,
                               transport=github_transport)
        state = result.get("state")
        status = "not_run"
        if result.get("ok") and state in ("success", "passed"):
            status = "passed"
        elif state in ("failure", "failed"):
            status = "failed"
        source_kind = "github_checks"
        uri_or_text = f"{source_ref} · {state} · {result.get('total', 0)}"
        previous_id = db.scalar(select(Evidence.id).where(
            Evidence.submission_id == submission_id, Evidence.criterion == criterion,
            Evidence.source_kind == source_kind, Evidence.verified_by_server,
        ).order_by(Evidence.created_at.desc(), Evidence.id.desc()).limit(1))

    evidence = Evidence(
        id=uuid.uuid4(),
        task_id=task.id,
        submission_id=submission_id,
        criterion=criterion,
        status=status,
        source_kind=source_kind,
        source_ref=source_ref,
        kind=kind,
        uri_or_text=uri_or_text,
        hash=hash_value,
        verified_by_server=verify_ci_settings is not None,
        supersedes_id=previous_id,
        created_by=actor.id,
        created_at=now,
    )
    db.add(evidence)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="evidence",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.evidence",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={"evidence": str(evidence.id)},
    )
    db.flush()
    return evidence


def resolve_evidence(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    evidence_id: uuid.UUID,
    status: str,
    reason: str,
    now: datetime,
    request_id: str | None = None,
    ip: str | None = None,
) -> Evidence:
    """Resolve contradictory evidence by appending an audited row.

    History is never updated or deleted: the new row names the evidence it
    supersedes. Only a project owner or administrator may resolve, and the
    reason is required.
    """

    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=True)
    _enforce_policy(
        db,
        action="create_evidence",
        actor=actor,
        project_id=task.project_id,
        task=task,
        audit_action="task.evidence.resolve",
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        membership=membership,
    )
    if membership is None or membership.role not in ADMIN_ROLES:
        raise DomainError(
            status_code=403,
            reason_code="insufficient_role",
            message="only a project owner or administrator may resolve evidence",
        )
    if task.archived_at is not None:
        raise _invalid_transition("task is archived")
    if status not in EVIDENCE_STATUSES:
        raise DomainError(
            status_code=422,
            reason_code="invalid_evidence_status",
            message="evidence status must be passed, failed or not_run",
        )
    original = db.get(Evidence, evidence_id)
    if original is None or original.task_id != task.id:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="evidence not found",
        )
    if original.server_attested:
        raise _evidence_conflict("ci_recheck_required", "refresh CI through the adapter")
    if original.supersedes_id is not None:
        raise DomainError(
            status_code=409,
            reason_code="invalid_resolution",
            message="a resolution row cannot itself be resolved",
        )
    if not original.criterion:
        raise DomainError(
            status_code=409,
            reason_code="invalid_resolution",
            message="only criterion-bound evidence can be resolved",
        )
    reason = reason.strip()
    if not reason:
        raise DomainError(
            status_code=422,
            reason_code="reason_required",
            message="resolving evidence requires a reason",
        )

    resolution = Evidence(
        id=uuid.uuid4(),
        task_id=task.id,
        submission_id=original.submission_id,
        criterion=original.criterion,
        status=status,
        source_kind="resolution",
        source_ref=reason,
        kind=original.kind,
        uri_or_text=reason,
        hash=None,
        verified_by_server=False,
        supersedes_id=original.id,
        created_by=actor.id,
        created_at=now,
    )
    db.add(resolution)
    db.flush()

    _record_event(
        db,
        task=task,
        from_state=task.state,
        to_state=task.state,
        command="evidence",
        actor_id=actor.id,
        version_before=task.version,
        version_after=task.version,
        now=now,
    )
    _audit(
        db,
        action="task.evidence.resolve",
        result="allow",
        actor_id=actor.id,
        project_id=task.project_id,
        target_type="task",
        target_id=task.id,
        request_id=request_id,
        ip=ip,
        details={
            "evidence": str(resolution.id),
            "supersedes": str(original.id),
            "status": status,
        },
    )
    db.flush()
    return resolution


def list_events(
    db: Session, *, actor: Participant, task_id: uuid.UUID
) -> list[TaskEvent]:
    task, _membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    return list(
        db.execute(
            select(TaskEvent)
            .where(TaskEvent.task_id == task.id)
            .order_by(TaskEvent.at, TaskEvent.id)
        ).scalars()
    )


def policy_decision(
    db: Session,
    *,
    actor: Participant,
    task_id: uuid.UUID,
    action: str,
) -> dict:
    task, membership = _load_task(db, actor=actor, task_id=task_id, lock=False)
    result = evaluate(
        db,
        action=action,
        participant=actor,
        project_id=task.project_id,
        task=task,
        membership=membership,
    )
    payload = result.as_dict()
    payload.update(
        {
            "action": action,
            "risk": task.risk,
            "autonomy": task.autonomy,
            "effective_autonomy": effective_autonomy(db, task),
            "formality": task.formality,
            "state": task.state,
        }
    )
    return payload
