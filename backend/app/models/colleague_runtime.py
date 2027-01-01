"""Colleague runtime: runs, context manifests, tool calls and task proposals.

A run is created when a colleague is ``@``-mentioned in a discussion. It is
executed by the worker in a bounded tool loop. The context manifest records
exactly which source revisions were placed into the prompt and why anything was
dropped, so a run can be audited without retaining the prompt itself. Tool calls
and ``task_proposal`` rows are the only side effects a colleague may produce;
tasks are created only after a human approves a proposal (ADR-051).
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

RUN_STATES = ("queued", "running", "completed", "blocked", "failed")
PROPOSAL_STATES = ("open", "accepted", "rejected")


class ColleagueRun(Base):
    __tablename__ = "colleague_run"
    management_job_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("job.id", ondelete="SET NULL"))
    dispatch_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    secretary_version: Mapped[int | None] = mapped_column(Integer)
    lead_version: Mapped[int | None] = mapped_column(Integer)
    management_consultation_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("management_consultation.id", ondelete="CASCADE"))
    management_step: Mapped[str | None] = mapped_column(String(24))
    management_batch_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("management_task_batch.id"))
    # Strategy channel addressee: 'lead' or 'advisor' (null for other runs).
    strategy_target: Mapped[str | None] = mapped_column(String(16))
    advisor_version: Mapped[int | None] = mapped_column(Integer)
    __table_args__ = (
        UniqueConstraint(
            "colleague_id",
            "trigger_message_id",
            name="uq_colleague_run_trigger",
        ),
        CheckConstraint(
            "status IN ('queued', 'running', 'completed', 'blocked', 'failed')",
            name="ck_colleague_run_status",
        ),
        CheckConstraint(
            "strategy_target IS NULL OR strategy_target IN ('lead', 'advisor')",
            name="ck_colleague_run_strategy_target",
        ),
        CheckConstraint("steps >= 0", name="ck_colleague_run_steps_nonnegative"),
        Index("ix_colleague_run_project", "project_id"),
        Index("ix_colleague_run_colleague", "colleague_id"),
        Index("ix_colleague_run_discussion", "discussion_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    colleague_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague.id", ondelete="SET NULL"),
        nullable=True,
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    discussion_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False
    )
    trigger_message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("message.id", ondelete="SET NULL"),
        nullable=True,
    )
    response_message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("message.id", ondelete="SET NULL"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'queued'")
    )
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    steps: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("0")
    )
    # Immutable configuration snapshot taken when execution starts. Every step
    # of the turn is pinned to these values even if an admin edits or disables
    # the config/provider while the run is in flight.
    revision_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague_revision.id", ondelete="SET NULL"),
        nullable=True,
    )
    model_config_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("model_config.id", ondelete="SET NULL"),
        nullable=True,
    )
    provider_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("model_provider.id", ondelete="SET NULL"),
        nullable=True,
    )
    requested_model_id: Mapped[str | None] = mapped_column(
        String(255), nullable=True
    )
    params: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    config_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    snapshot_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )


class ColleagueRunStop(Base):
    """Per-run stop switch (KNOW-04.2 F1): one row stops one colleague run.

    Deliberately declared WITHOUT a foreign key to ``colleague_run``: the
    worker keeps the ``colleague_run`` row locked FOR UPDATE for the whole
    turn, so an FK insert would block on its KEY SHARE lock and the owner's
    stop request could not be committed while the turn is in flight. The
    runtime reads the plain row between model steps and before every tool
    dispatch and sees a stop as soon as it is committed.
    """

    __tablename__ = "colleague_run_stop"

    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), nullable=False
    )
    requested_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    requested_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), nullable=True
    )


class ContextManifest(Base):
    __tablename__ = "context_manifest"
    __table_args__ = (
        Index("ix_context_manifest_run_step", "run_id", "step"),
        CheckConstraint(
            "token_estimate >= 0",
            name="ck_context_manifest_token_estimate_nonnegative",
        ),
        CheckConstraint(
            "token_limit > 0", name="ck_context_manifest_token_limit_positive"
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    run_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("colleague_run.id", ondelete="CASCADE"), nullable=False
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    # Exact revisions that produced the prompt (ADR-050 identity pinning).
    colleague_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague_revision.id", ondelete="SET NULL"),
        nullable=True,
    )
    model_config_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("model_config.id", ondelete="SET NULL"),
        nullable=True,
    )
    provider_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("model_provider.id", ondelete="SET NULL"),
        nullable=True,
    )
    purpose: Mapped[str] = mapped_column(String(16), nullable=False)
    # One manifest per model call; ``step`` is 1-based within the run.
    step: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("0")
    )
    items: Mapped[list] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    dropped_items: Mapped[list] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    # Token split (system, schemas, history, tool_outputs, reserve) plus the
    # per-call tool result digests; bodies are never retained.
    breakdown: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    tool_outputs: Mapped[list] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    token_estimate: Mapped[int] = mapped_column(Integer, nullable=False)
    token_limit: Mapped[int] = mapped_column(Integer, nullable=False)
    truncated: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class ColleagueToolCall(Base):
    __tablename__ = "colleague_tool_call"
    __table_args__ = (
        CheckConstraint("step >= 1", name="ck_colleague_tool_call_step_positive"),
        Index("ix_colleague_tool_call_run", "run_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    run_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("colleague_run.id", ondelete="CASCADE"), nullable=False
    )
    step: Mapped[int] = mapped_column(Integer, nullable=False)
    tool_name: Mapped[str] = mapped_column(String(80), nullable=False)
    arguments: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    allowed: Mapped[bool] = mapped_column(Boolean, nullable=False)
    request_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    result: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    reason_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class TaskProposal(Base):
    __tablename__ = "task_proposal"
    __table_args__ = (
        CheckConstraint(
            "status IN ('open', 'accepted', 'rejected')",
            name="ck_task_proposal_status",
        ),
        CheckConstraint(
            "risk IN ('low', 'medium', 'high', 'critical')",
            name="ck_task_proposal_risk",
        ),
        CheckConstraint(
            "autonomy IN ('a0', 'a1', 'a2', 'a3')",
            name="ck_task_proposal_autonomy",
        ),
        CheckConstraint(
            "formality IN ('l0', 'l1', 'l2')",
            name="ck_task_proposal_formality",
        ),
        Index("ix_task_proposal_project_status", "project_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    colleague_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague.id", ondelete="SET NULL"),
        nullable=True,
    )
    run_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague_run.id", ondelete="SET NULL"),
        nullable=True,
    )
    discussion_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("discussion.id", ondelete="SET NULL"),
        nullable=True,
    )
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    risk: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'low'")
    )
    autonomy: Mapped[str] = mapped_column(
        String(8), nullable=False, server_default=text("'a1'")
    )
    formality: Mapped[str] = mapped_column(
        String(8), nullable=False, server_default=text("'l1'")
    )
    source_refs: Mapped[list] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'open'")
    )
    created_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
    )
    decided_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="SET NULL"),
        nullable=True,
    )
    decided_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
