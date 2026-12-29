"""Durable project management consultation and plan candidate."""
import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, Integer, String, Text, func, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class ManagementConsultation(Base):
    __tablename__ = "management_consultation"
    __table_args__ = (
        CheckConstraint(
            "state IN ('drafting', 'awaiting_opinion', 'awaiting_initiator', "
            "'awaiting_reply', 'awaiting_final', 'proposed', 'blocked', 'cancelled')",
            name="ck_management_consultation_state",
        ),
        CheckConstraint("clarification_count BETWEEN 0 AND 1", name="ck_management_consultation_clarification"),
        Index("ix_management_consultation_project_created", "project_id", "created_at"),
        Index(
            "uq_management_consultation_active_project", "project_id", unique=True,
            postgresql_where=text("state NOT IN ('proposed', 'blocked', 'cancelled')"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id", ondelete="CASCADE"), nullable=False)
    discussion_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False)
    request_message_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("message.id", ondelete="SET NULL"))
    initiator_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    lead_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    advisor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    lead_version: Mapped[int] = mapped_column(Integer, nullable=False)
    advisor_version: Mapped[int] = mapped_column(Integer, nullable=False)
    policy_version: Mapped[int] = mapped_column(Integer, nullable=False)
    lead_model_revision_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("colleague_revision.id", ondelete="SET NULL"))
    advisor_model_revision_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("colleague_revision.id", ondelete="SET NULL"))
    base_plan_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    state: Mapped[str] = mapped_column(String(24), nullable=False, server_default=text("'drafting'"))
    expected_actor_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"))
    clarification_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    draft: Mapped[dict | None] = mapped_column(JSONB)
    opinion: Mapped[dict | None] = mapped_column(JSONB)
    clarification: Mapped[dict | None] = mapped_column(JSONB)
    reply: Mapped[dict | None] = mapped_column(JSONB)
    final: Mapped[dict | None] = mapped_column(JSONB)
    source_refs: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'"))
    context_snapshot: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'"))
    proposal_hash: Mapped[str | None] = mapped_column(String(64))
    error_code: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class PlanRevision(Base):
    __tablename__ = "management_plan_revision"
    __table_args__ = (Index("uq_management_plan_number", "project_id", "number", unique=True),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id"), nullable=False)
    consultation_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_consultation.id"), unique=True)
    parent_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("management_plan_revision.id"))
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    content: Mapped[dict] = mapped_column(JSONB, nullable=False)
    digest: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PlanProgress(Base):
    __tablename__ = "management_plan_progress"

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id"), primary_key=True)
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_plan_revision.id"))
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    current_stage_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    completed: Mapped[dict] = mapped_column(JSONB, nullable=False)


class ManagementDecision(Base):
    __tablename__ = "management_decision"
    __table_args__ = (Index("uq_management_decision_subject", "revision_id", "operation", "progress_version", unique=True),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_plan_revision.id"))
    actor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id"))
    operation: Mapped[str] = mapped_column(String(24), nullable=False)
    outcome: Mapped[str] = mapped_column(String(24), nullable=False)
    progress_version: Mapped[int] = mapped_column(Integer, nullable=False)
    subject_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    facts: Mapped[dict] = mapped_column(JSONB, nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ManagementTaskBatch(Base):
    __tablename__ = "management_task_batch"
    __table_args__ = (
        Index("ix_management_task_batch_project", "project_id", "created_at"),
        Index("uq_management_task_batch_open", "project_id", unique=True,
              postgresql_where=text("state IN ('preparing', 'proposed')")),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id"))
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_plan_revision.id"))
    owner_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id"))
    lead_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id"))
    lead_version: Mapped[int] = mapped_column(Integer)
    policy_version: Mapped[int] = mapped_column(Integer)
    progress_version: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(24))
    input: Mapped[dict] = mapped_column(JSONB)
    proposal: Mapped[dict | None] = mapped_column(JSONB)
    digest: Mapped[str | None] = mapped_column(String(64))
    result: Mapped[dict | None] = mapped_column(JSONB)
    error_code: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ManagementWork(Base):
    __tablename__ = "management_work"
    __table_args__ = (Index("uq_management_work_task", "project_id", "task_id", unique=True),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id"))
    task_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("task.id"))
    fingerprint: Mapped[str] = mapped_column(String(64))


class StageTask(Base):
    __tablename__ = "management_stage_task"

    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_plan_revision.id"), primary_key=True)
    stage_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    work_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_work.id"), primary_key=True)
    spec_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("spec_revision.id"))
    batch_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("management_task_batch.id"))


class TaskDependency(Base):
    __tablename__ = "task_dependency"
    __table_args__ = (
        CheckConstraint("task_id <> predecessor_id", name="ck_task_dependency_distinct"),
        Index("ix_task_dependency_predecessor", "predecessor_id"),
    )

    task_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("task.id"), primary_key=True)
    predecessor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("task.id"), primary_key=True)
    # NULL batch_id marks a manually created dependency; executor (batch)
    # dependencies keep their batch reference.
    batch_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("management_task_batch.id"))
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
