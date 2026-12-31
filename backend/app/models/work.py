"""Work-item artefacts: specs, assignments, runs, submissions, reviews,
approvals, evidence and the task transition journal.

``spec_revision``, ``submission``, ``review``, ``evidence`` and ``task_event``
are append-only. The database enforces this with triggers (migration
``0003_domain``); the application never updates or deletes these rows.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

REVIEW_VERDICTS = ("approve", "request_changes", "reject")
APPROVAL_KINDS = ("risk", "review", "merge")
APPROVAL_DECISIONS = ("approve", "reject")
RUN_KINDS = ("manual", "external")
EVIDENCE_STATUSES = ("passed", "failed", "not_run")


class SpecRevision(Base):
    __tablename__ = "spec_revision"
    __table_args__ = (
        UniqueConstraint("task_id", "number", name="uq_spec_revision_task_number"),
        CheckConstraint("number >= 1", name="ck_spec_revision_number_positive"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    criteria: Mapped[list | None] = mapped_column(JSONB, nullable=True)
    management_origin: Mapped[dict | None] = mapped_column(JSONB)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Assignment(Base):
    __tablename__ = "assignment"
    __table_args__ = (
        Index(
            "uq_assignment_active_task",
            "task_id",
            unique=True,
            postgresql_where=text("released_at IS NULL"),
        ),
        CheckConstraint(
            "autonomy_ceiling IS NULL "
            "OR autonomy_ceiling IN ('a0', 'a1', 'a2', 'a3')",
            name="ck_assignment_autonomy_ceiling",
        ),
        CheckConstraint("version >= 1", name="ck_assignment_version_positive"),
        Index("ix_assignment_claim_token", "claim_token_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    role: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'assignee'")
    )
    assigned_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    assigned_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    released_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    autonomy_ceiling: Mapped[str | None] = mapped_column(
        String(8), nullable=True
    )
    # Harness lease state (ТЗ-03 D1). An assignment is ``open`` when it has no
    # active lease; claiming stamps the token and a lease deadline. The lazy
    # expiry sweep clears these columns and bumps ``version``.
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    claimed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    lease_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_activity_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    work_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    claim_spec_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("spec_revision.id"), nullable=True
    )
    claim_token_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("api_token.id", ondelete="SET NULL"),
        nullable=True,
    )


class AssignmentBlocker(Base):
    """A blocker raised by a harness executor.

    Only the harness appends blockers; a human closes one through the session
    API, which returns the assignment to work. Rows are never deleted so the
    history remains visible in ``status`` and in the audit log.
    """

    __tablename__ = "assignment_blocker"
    __table_args__ = (
        Index("ix_assignment_blocker_assignment", "assignment_id"),
        Index("ix_assignment_blocker_project", "project_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    assignment_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("assignment.id", ondelete="CASCADE"), nullable=False
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    needs_human: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("true")
    )
    links: Mapped[list | None] = mapped_column(JSONB, nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    resolved_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    resolved_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="SET NULL"),
        nullable=True,
    )
    resolution_comment: Mapped[str | None] = mapped_column(
        Text, nullable=True
    )


class Run(Base):
    __tablename__ = "run"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('manual', 'external')",
            name="ck_run_kind",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    assignment_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("assignment.id", ondelete="SET NULL"), nullable=True
    )
    kind: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'manual'")
    )
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    finished_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    outcome: Mapped[str | None] = mapped_column(String(32), nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    external_ref: Mapped[str | None] = mapped_column(String(512), nullable=True)


class Submission(Base):
    team_revision: Mapped[int] = mapped_column(Integer, server_default="0")
    __tablename__ = "submission"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    run_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("run.id", ondelete="CASCADE"), nullable=False
    )
    spec_revision_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("spec_revision.id", ondelete="RESTRICT"), nullable=False
    )
    repository_snapshot: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    summary: Mapped[str] = mapped_column(Text, nullable=False)
    payload: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    executor_participant_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=True
    )
    on_behalf_of: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Review(Base):
    __tablename__ = "review"
    __table_args__ = (
        CheckConstraint(
            "verdict IN ('approve', 'request_changes', 'reject')",
            name="ck_review_verdict",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    submission_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("submission.id", ondelete="CASCADE"), nullable=False
    )
    reviewer_participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    verdict: Mapped[str] = mapped_column(String(16), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Approval(Base):
    __tablename__ = "approval"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('risk', 'review', 'merge')",
            name="ck_approval_kind",
        ),
        CheckConstraint(
            "decision IN ('approve', 'reject')",
            name="ck_approval_decision",
        ),
        Index("ix_approval_task_kind", "task_id", "kind"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    approver_participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    decision: Mapped[str] = mapped_column(String(16), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    invalidated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    subject_kind: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'task_profile'")
    )
    subject_snapshot: Mapped[dict | None] = mapped_column(
        JSONB, nullable=True
    )
    invalidated_reason: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class Evidence(Base):
    __tablename__ = "evidence"
    __table_args__ = (
        CheckConstraint(
            "status IN ('passed', 'failed', 'not_run')",
            name="ck_evidence_status",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    submission_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("submission.id", ondelete="SET NULL"), nullable=True
    )
    criterion: Mapped[str | None] = mapped_column(String(200), nullable=True)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'not_run'")
    )
    source_kind: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'manual'")
    )
    source_ref: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    kind: Mapped[str] = mapped_column(String(64), nullable=False)
    uri_or_text: Mapped[str] = mapped_column(Text, nullable=False)
    hash: Mapped[str | None] = mapped_column(String(128), nullable=True)
    verified_by_server: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    supersedes_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("evidence.id", ondelete="SET NULL"), nullable=True
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    @property
    def server_attested(self) -> bool:
        # Legacy rows could inherit a trust flag from an unverified source label.
        return self.verified_by_server and self.source_kind == "github_checks"


class ReviewResolution(Base):
    __tablename__ = "review_resolution"
    __table_args__ = (
        UniqueConstraint(
            "review_id", name="uq_review_resolution_review"
        ),
        Index("ix_review_resolution_task", "task_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    review_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("review.id", ondelete="CASCADE"), nullable=False
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    resolved_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    comment: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class TaskEvent(Base):
    __tablename__ = "task_event"
    __table_args__ = (
        Index("ix_task_event_task_at", "task_id", "at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    from_state: Mapped[str | None] = mapped_column(String(16), nullable=True)
    to_state: Mapped[str] = mapped_column(String(16), nullable=False)
    command: Mapped[str] = mapped_column(String(32), nullable=False)
    actor_participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    spec_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("spec_revision.id", ondelete="SET NULL", name="fk_task_event_spec"),
    )
    version_before: Mapped[int] = mapped_column(Integer, nullable=False)
    version_after: Mapped[int] = mapped_column(Integer, nullable=False)
