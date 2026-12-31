"""Computed project policy engine (ADR-052).

A single service performs three independent checks for every decision:

1. ``authorization`` — identity, membership and role.
2. ``policy`` — the versioned Risk×Autonomy table of the project.
3. ``feasibility`` — technical executability at this stage (no Git/L2 yet).

The overall decision is a combination of the three; every result always carries
a stable reason code. The Risk×Autonomy values below are *proposed defaults*,
not owner-approved thresholds (ADR-052 explicitly leaves the matrix to be
defined during implementation).
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.project_policy import ProjectPolicy
from app.models.instance_settings import InstanceSettings
from app.models.task import Task
from app.models.work import (
    Approval,
    Assignment,
    Submission,
)
from app.services.membership import active_membership
from app.services.task_dependencies import blocking_predecessors

# --- Reason codes (stable, machine readable) -------------------------------
REASON_ALLOWED = "allowed"
REASON_POLICY_DENIED = "policy_denied"
REASON_NEEDS_HUMAN_APPROVAL = "needs_human_approval"
REASON_NOT_FEASIBLE = "not_feasible"
REASON_STALE_VERSION = "stale_version"
REASON_NOT_A_MEMBER = "not_a_member"
REASON_INSUFFICIENT_ROLE = "insufficient_role"
REASON_INVALID_TRANSITION = "invalid_transition"
REASON_STOPPED_INSTALLATION = "stopped_installation"
REASON_STOPPED_PROJECT = "stopped_project"
REASON_STOPPED_PARTICIPANT = "stopped_participant"
REASON_UNKNOWN_ACTION = "unknown_action"
STOP_REASON_CODES = frozenset(
    {
        REASON_STOPPED_INSTALLATION,
        REASON_STOPPED_PROJECT,
        REASON_STOPPED_PARTICIPANT,
    }
)

# --- Roles ----------------------------------------------------------------
READ_ROLES = frozenset({"owner", "admin", "member", "viewer"})
WRITE_ROLES = frozenset({"owner", "admin", "member"})
ADMIN_ROLES = frozenset({"owner", "admin"})

ACTION_ROLES: dict[str, frozenset[str]] = {
    "management.configure": frozenset({"owner"}),
    "management.chat_request": frozenset({"owner"}),
    "management.prepare": frozenset({"owner"}),
    "management.consult": WRITE_ROLES,
    "management.activate": WRITE_ROLES,
    "management.advance": WRITE_ROLES,
    "management.apply_batch": WRITE_ROLES,
    "management.decide": WRITE_ROLES,
    "read": READ_ROLES,
    "list": READ_ROLES,
    "events": READ_ROLES,
    "policy_decision": READ_ROLES,
    "plan_chat": WRITE_ROLES,
    "create_task": WRITE_ROLES,
    "patch_task": WRITE_ROLES,
    # PRJ-01.6: проект «Идеи». Автор/участник создаёт и комментирует,
    # решение о судьбе идеи фиксирует владелец/администратор (или лид проекта,
    # проверяемый сервисом явно).
    "idea.create": WRITE_ROLES,
    "idea.edit": WRITE_ROLES,
    "idea.comment": WRITE_ROLES,
    "idea.decide": ADMIN_ROLES,
    "change_profile": WRITE_ROLES,
    "plan": WRITE_ROLES,
    "start": WRITE_ROLES,
    "submit_review": WRITE_ROLES,
    "request_changes": WRITE_ROLES,
    "spec_revision": WRITE_ROLES,
    "spec_decision": frozenset({"owner"}),
    "create_submission": WRITE_ROLES,
    "create_review": WRITE_ROLES,
    "resolve_review": ADMIN_ROLES,
    "create_evidence": WRITE_ROLES,
    "approve": ADMIN_ROLES,
    "reopen": ADMIN_ROLES,
    "archive": ADMIN_ROLES,
    "create_approval": ADMIN_ROLES,
    "git_operation": ADMIN_ROLES,
    "git_merge": ADMIN_ROLES,
    "publish": ADMIN_ROLES,
    "l2_operation": ADMIN_ROLES,
    "decide_proposal": ADMIN_ROLES,
}

READ_ACTIONS = frozenset(
    {"read", "list", "events", "policy_decision"}
)

# The Risk×Autonomy matrix governs whether a work item may be *completed*
# autonomously. Planning, drafting, reviewing and granting approvals are
# normal collaboration steps and are not gated by the matrix; they remain
# protected by role checks. Git/L2 actions are handled by feasibility.
POLICY_GATED_ACTIONS = frozenset({"approve"})

# Git and formal-L2 execution are not implemented at this stage. These actions
# are technically infeasible (`not_feasible`), which is distinct from a policy
# prohibition (`policy_denied`).
GIT_ACTIONS = frozenset({"git_operation", "git_merge", "publish", "l2_operation"})

# A stop switch blocks task lifecycle mutations and AI/automatic steps. It does
# not gate reading, discussion messages, proposals/decisions or votes: people
# keep access (ADR-027, task brief C1). This is the separate ``availability``
# check, not part of ``policy`` or ``feasibility``.
AVAILABILITY_GATED_ACTIONS = frozenset(
    {
        "management.configure",
        "management.chat_request",
        "management.prepare",
        "management.consult",
        "management.activate",
        "management.advance",
        "management.apply_batch",
        "management.decide",
        "create_task",
        "patch_task",
        "idea.create",
        "idea.edit",
        "idea.decide",
        "change_profile",
        "plan",
        "start",
        "submit_review",
        "request_changes",
        "approve",
        "reopen",
        "archive",
        "spec_revision",
        "spec_decision",
        "create_submission",
        "create_review",
        "resolve_review",
        "create_evidence",
        "create_approval",
    }
)

# Proposal decisions are open to people even while a stop switch is engaged;
# only an AI decision is gated, so a stop halts machine decisions but never
# silences human voting (ADR-027, brief C1/B7).
AI_AVAILABILITY_GATED_ACTIONS = frozenset({"decide_proposal"})

# --- Proposed default Risk×Autonomy matrix (NOT owner-approved) ------------
# Values are decisions for carrying out a work item transition. "ask" means a
# human approval is required; "deny" cannot be lifted by approval.
DEFAULT_RULES: dict[str, dict[str, str]] = {
    "low": {"a0": "ask", "a1": "allow", "a2": "allow", "a3": "allow"},
    "medium": {"a0": "ask", "a1": "ask", "a2": "allow", "a3": "allow"},
    "high": {"a0": "ask", "a1": "ask", "a2": "ask", "a3": "ask"},
    "critical": {"a0": "ask", "a1": "ask", "a2": "ask", "a3": "ask"},
}

HUMAN_APPROVAL_RISKS = frozenset({"high", "critical"})

AUTONOMY_ORDER = {"a0": 0, "a1": 1, "a2": 2, "a3": 3}


@dataclass
class PolicyResult:
    decision: str
    reason_code: str
    reasons: list[dict[str, Any]] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "reason_code": self.reason_code,
            "reasons": self.reasons,
        }


def _entry(
    check: str,
    decision: str,
    reason_code: str | None,
    message: str,
    **extra: Any,
) -> dict[str, Any]:
    payload = {
        "check": check,
        "decision": decision,
        "reason_code": reason_code,
        "message": message,
    }
    payload.update(extra)
    return payload


def _merge_rules(stored: dict | None) -> dict[str, dict[str, str]]:
    """Overlay stored rules onto the defaults, ignoring unknown shapes."""

    rules = {risk: dict(cells) for risk, cells in DEFAULT_RULES.items()}
    if isinstance(stored, dict):
        for risk, cells in stored.items():
            if risk in rules and isinstance(cells, dict):
                for autonomy, value in cells.items():
                    if autonomy in rules[risk] and value in ("allow", "ask", "deny"):
                        rules[risk][autonomy] = value
    return rules


def latest_policy(db: Session, project_id: uuid.UUID) -> ProjectPolicy | None:
    return db.execute(
        select(ProjectPolicy)
        .where(ProjectPolicy.project_id == project_id)
        .order_by(ProjectPolicy.version.desc())
        .limit(1)
    ).scalar_one_or_none()


def effective_rules(db: Session, project_id: uuid.UUID) -> dict[str, dict[str, str]]:
    policy = latest_policy(db, project_id)
    return _merge_rules(policy.rules if policy is not None else None)


def management_autonomy(policy: ProjectPolicy | None) -> tuple[str, str]:
    """Delegation is project-specific and cannot raise the project ceiling."""
    rules = policy.rules if policy else {}
    mode = rules.get("management_autonomy", "a1")
    ceiling = rules.get("max_autonomy", "a3")
    if mode not in ("a1", "a2", "a3"):
        mode = "a1"
    if ceiling not in ("a0", "a1", "a2", "a3"):
        ceiling = "a0"
    return mode, min(mode, ceiling, key=AUTONOMY_ORDER.__getitem__)


def effective_autonomy(db: Session, task: Task) -> str:
    """Least privilege across the card, project policy and delegation.

    The stored card value is a request, not authority: a delegated assignment
    ceiling and an explicit project ``max_autonomy`` can only lower it.
    """

    candidates = [task.autonomy]
    policy = latest_policy(db, task.project_id)
    if policy is not None and isinstance(policy.rules, dict):
        policy_max = policy.rules.get("max_autonomy")
        if policy_max in AUTONOMY_ORDER:
            candidates.append(policy_max)
    ceiling = db.execute(
        select(Assignment.autonomy_ceiling)
        .where(
            Assignment.task_id == task.id,
            Assignment.released_at.is_(None),
        )
        .limit(1)
    ).scalar_one_or_none()
    if ceiling in AUTONOMY_ORDER:
        candidates.append(ceiling)
    return min(
        (value for value in candidates if value in AUTONOMY_ORDER),
        key=lambda value: AUTONOMY_ORDER[value],
        default="a0",
    )


def task_subject_snapshot(db: Session, task: Task) -> dict[str, Any]:
    """Immutable description of what an approval is valid for.

    A change to the spec, submission, profile, effective autonomy or policy
    version makes the snapshot diverge, so an old approval can no longer be
    applied even if it was never explicitly invalidated.
    """

    from app.services.specs import execution_revision

    spec = execution_revision(db, task.id)
    submission = None
    if spec is not None:
        submission = db.execute(
            select(Submission)
            .where(
                Submission.task_id == task.id,
                Submission.spec_revision_id == spec.id,
            )
            .order_by(
                Submission.created_at.desc(), Submission.id.desc()
            )
            .limit(1)
        ).scalar_one_or_none()
    policy = latest_policy(db, task.project_id)
    return {
        "task_id": str(task.id),
        "risk": task.risk,
        "autonomy": task.autonomy,
        "effective_autonomy": effective_autonomy(db, task),
        "formality": task.formality,
        "spec_revision_id": str(spec.id) if spec is not None else None,
        "submission_id": (
            str(submission.id) if submission is not None else None
        ),
        "policy_version": policy.version if policy is not None else None,
    }


def has_active_human_approval(
    db: Session, *, task: Task, kind: str = "risk"
) -> bool:
    snapshot = task_subject_snapshot(db, task)
    now = datetime.now(timezone.utc)
    stmt = (
        select(Approval.id)
        .join(
            Participant,
            Participant.id == Approval.approver_participant_id,
        )
        .where(
            Approval.task_id == task.id,
            Approval.kind == kind,
            Approval.subject_kind == "task_profile",
            Approval.decision == "approve",
            Approval.invalidated_at.is_(None),
            Approval.subject_snapshot == snapshot,
            or_(
                Approval.expires_at.is_(None),
                Approval.expires_at > now,
            ),
            Participant.kind == "human",
        )
        .limit(1)
    )
    return db.execute(stmt).first() is not None


def _authorization(
    db: Session,
    *,
    participant: Participant,
    project_id: uuid.UUID | None,
    action: str,
    membership: Membership | None,
) -> tuple[str, str | None, dict[str, Any]]:
    if action not in ACTION_ROLES:
        return (
            "deny",
            REASON_UNKNOWN_ACTION,
            _entry(
                "authorization",
                "deny",
                REASON_UNKNOWN_ACTION,
                f"unknown action '{action}' is denied",
                action=action,
            ),
        )
    required = ACTION_ROLES[action]
    if project_id is None:
        return (
            "allow",
            None,
            _entry("authorization", "allow", None, "no project scope required"),
        )
    if membership is None:
        membership = active_membership(
            db,
            participant_id=participant.id,
            scope_kind="project",
            scope_id=project_id,
        )
    if membership is None:
        return (
            "deny",
            REASON_NOT_A_MEMBER,
            _entry(
                "authorization",
                "deny",
                REASON_NOT_A_MEMBER,
                "participant is not an active member of the project",
            ),
        )
    if membership.role not in required:
        return (
            "deny",
            REASON_INSUFFICIENT_ROLE,
            _entry(
                "authorization",
                "deny",
                REASON_INSUFFICIENT_ROLE,
                f"role '{membership.role}' may not perform '{action}'",
                role=membership.role,
                required_roles=sorted(required),
            ),
        )
    return (
        "allow",
        None,
        _entry(
            "authorization",
            "allow",
            None,
            f"role '{membership.role}' may perform '{action}'",
            role=membership.role,
        ),
    )


def _availability(
    db: Session,
    *,
    participant: Participant,
    project_id: uuid.UUID | None,
    action: str,
) -> tuple[str, str | None, dict[str, Any]]:
    """Separate stop-switch check (availability), distinct from policy.

    Installation stop covers everything, then project stop, then a stop of the
    acting participant. Only lifecycle/AI actions are gated; people still read,
    discuss and vote while stopped.
    """

    gated = action in AVAILABILITY_GATED_ACTIONS
    if action in AI_AVAILABILITY_GATED_ACTIONS:
        if participant.kind != "ai":
            return (
                "allow",
                None,
                _entry(
                    "availability",
                    "allow",
                    None,
                    "only AI actions are gated by the stop switches here",
                ),
            )
        gated = True
    if not gated:
        return (
            "allow",
            None,
            _entry(
                "availability",
                "allow",
                None,
                "no availability gate for this action",
            ),
        )

    # Lock the stop-switch rows so a concurrent stop cannot commit between this
    # check and the effect the caller performs in the same transaction. Lock
    # order is fixed (installation → project → participant) to avoid deadlock.
    stopped_all = db.execute(
        select(InstanceSettings.stopped_all)
        .where(InstanceSettings.id == 1)
        .with_for_update(read=True)
    ).scalar_one_or_none()
    if stopped_all:
        return (
            "deny",
            REASON_STOPPED_INSTALLATION,
            _entry(
                "availability",
                "deny",
                REASON_STOPPED_INSTALLATION,
                "the installation is stopped",
                scope="installation",
            ),
        )

    if project_id is not None:
        project_stopped = db.execute(
            select(Project.stopped)
            .where(Project.id == project_id)
            .with_for_update(read=True)
        ).scalar_one_or_none()
        if project_stopped:
            return (
                "deny",
                REASON_STOPPED_PROJECT,
                _entry(
                    "availability",
                    "deny",
                    REASON_STOPPED_PROJECT,
                    "the project is stopped",
                    scope="project",
                ),
            )

    participant_stopped = db.execute(
        select(Participant.stopped)
        .where(Participant.id == participant.id)
        .with_for_update(read=True)
    ).scalar_one_or_none()
    if participant_stopped:
        return (
            "deny",
            REASON_STOPPED_PARTICIPANT,
            _entry(
                "availability",
                "deny",
                REASON_STOPPED_PARTICIPANT,
                "the participant is stopped",
                scope="participant",
            ),
        )

    return (
        "allow",
        None,
        _entry(
            "availability",
            "allow",
            None,
            "no stop switch applies to this action",
        ),
    )


def _feasibility(
    *, action: str, task: Task | None
) -> tuple[str, str | None, dict[str, Any]]:
    if action in GIT_ACTIONS:
        return (
            "deny",
            REASON_NOT_FEASIBLE,
            _entry(
                "feasibility",
                "deny",
                REASON_NOT_FEASIBLE,
                "Git operations are not available at this stage",
            ),
        )
    if task is not None and task.formality == "l2" and action not in READ_ACTIONS:
        return (
            "deny",
            REASON_NOT_FEASIBLE,
            _entry(
                "feasibility",
                "deny",
                REASON_NOT_FEASIBLE,
                "L2 formal execution is not available at this stage",
                formality=task.formality,
            ),
        )
    return (
        "allow",
        None,
        _entry(
            "feasibility",
            "allow",
            None,
            "action is technically executable at this stage",
        ),
    )


def _policy(
    db: Session,
    *,
    project_id: uuid.UUID | None,
    action: str,
    task: Task | None,
    human_approval: bool | None,
    management_risk: str | None = None,
    owner_action: bool = False,
) -> tuple[str, str | None, dict[str, Any]]:
    if action in READ_ACTIONS or project_id is None:
        return (
            "allow",
            None,
            _entry("policy", "allow", None, "no policy gate for this action"),
        )
    management_action = action in ("management.activate", "management.advance", "management.apply_batch")
    if action not in POLICY_GATED_ACTIONS and not management_action:
        return (
            "allow",
            None,
            _entry(
                "policy",
                "allow",
                None,
                f"action '{action}' is not gated by the Risk×Autonomy matrix",
            ),
        )

    if management_action:
        risk = management_risk or "high"
        _, autonomy = management_autonomy(latest_policy(db, project_id))
    else:
        risk = task.risk if task is not None else "low"
        autonomy = effective_autonomy(db, task) if task is not None else "a1"
    rules = effective_rules(db, project_id)
    cell = rules.get(risk, {}).get(autonomy, "ask")

    if human_approval is None and task is not None:
        human_approval = has_active_human_approval(db, task=task)

    if cell == "deny" or (management_action and autonomy == "a0" and not owner_action):
        return (
            "deny",
            REASON_POLICY_DENIED,
            _entry(
                "policy",
                "deny",
                REASON_POLICY_DENIED,
                f"policy forbids risk={risk} autonomy={autonomy}",
                risk=risk,
                autonomy=autonomy,
            ),
        )

    minimum = "a3" if action == "management.activate" else "a2"
    needs_human = (risk in HUMAN_APPROVAL_RISKS or cell == "ask" or
                   (management_action and AUTONOMY_ORDER[autonomy] < AUTONOMY_ORDER[minimum]))
    if needs_human and not human_approval:
        return (
            "ask",
            REASON_NEEDS_HUMAN_APPROVAL,
            _entry(
                "policy",
                "ask",
                REASON_NEEDS_HUMAN_APPROVAL,
                "a human approval is required before this action",
                risk=risk,
                autonomy=autonomy,
            ),
        )

    return (
        "allow",
        None,
        _entry(
            "policy",
            "allow",
            None,
            f"policy permits risk={risk} autonomy={autonomy}",
            risk=risk,
            autonomy=autonomy,
        ),
    )


def evaluate(
    db: Session,
    *,
    action: str,
    participant: Participant,
    project_id: uuid.UUID | None,
    task: Task | None = None,
    membership: Membership | None = None,
    human_approval: bool | None = None,
    management_risk: str | None = None,
    owner_action: bool = False,
) -> PolicyResult:
    """Run all independent checks and combine them.

    The checks are: authorization → availability (stop switches) → feasibility
    → policy. Precedence for the primary reason code: authorization →
    availability → feasibility → policy deny → needs human approval → allowed.
    A ``deny`` is never lifted by an approval.
    """

    auth_decision, auth_code, auth_entry = _authorization(
        db,
        participant=participant,
        project_id=project_id,
        action=action,
        membership=membership,
    )
    avail_decision, avail_code, avail_entry = _availability(
        db,
        participant=participant,
        project_id=project_id,
        action=action,
    )
    feas_decision, feas_code, feas_entry = _feasibility(
        action=action, task=task
    )
    if action == "start" and task is not None and feas_decision != "deny":
        blockers = blocking_predecessors(db, task, lock=True)
        if task.spec_state is not None and task.approved_spec_revision_id is None:
            feas_decision, feas_code = "deny", "spec_approval_required"
            feas_entry = _entry("feasibility", feas_decision, feas_code, "approve a specification before starting")
        elif blockers:
            feas_decision, feas_code = "deny", "task_dependencies_open"
            feas_entry = _entry("feasibility", feas_decision, feas_code, "task prerequisites are incomplete",
                                predecessor_ids=[str(value) for value in blockers])
    pol_decision, pol_code, pol_entry = _policy(
        db,
        project_id=project_id,
        action=action,
        task=task,
        human_approval=human_approval,
        management_risk=management_risk,
        owner_action=owner_action,
    )

    reasons = [auth_entry, avail_entry, feas_entry, pol_entry]

    if auth_decision == "deny":
        overall, code = "deny", auth_code
    elif avail_decision == "deny":
        overall, code = "deny", avail_code
    elif feas_decision == "deny":
        overall, code = "deny", feas_code
    elif pol_decision == "deny":
        overall, code = "deny", pol_code
    elif pol_decision == "ask":
        overall, code = "ask", pol_code
    else:
        overall, code = "allow", REASON_ALLOWED

    return PolicyResult(
        decision=overall,
        reason_code=code or REASON_ALLOWED,
        reasons=reasons,
    )
