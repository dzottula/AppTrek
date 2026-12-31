"""Task / work item and its Kanban lifecycle fields.

The ``state`` column is never written directly by clients: transitions go
through explicit command endpoints that validate the state×command pair, bump
``version`` and append a ``task_event`` (ADR-027).
"""

import uuid
from datetime import datetime

from sqlalchemy import (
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

TASK_STATES = ("idea", "planned", "in_progress", "in_review", "done")
RISK_LEVELS = ("low", "medium", "high", "critical")
AUTONOMY_LEVELS = ("a0", "a1", "a2", "a3")
FORMALITY_LEVELS = ("l0", "l1", "l2")


class Task(Base):
    team: Mapped[dict | None] = mapped_column(JSONB)
    complexity: Mapped[int] = mapped_column(Integer, server_default="1")
    priority: Mapped[str] = mapped_column(String(12), server_default="normal")
    acceptance_criteria: Mapped[str | None] = mapped_column(Text)
    team_revision: Mapped[int] = mapped_column(Integer, server_default="0")
    __tablename__ = "task"
    __table_args__ = (
        CheckConstraint("complexity BETWEEN 1 AND 3", name="ck_task_complexity"),
        CheckConstraint("priority IN ('low','normal','high','blocker')", name="ck_task_priority"),
        CheckConstraint(
            "state IN ('idea', 'planned', 'in_progress', 'in_review', 'done')",
            name="ck_task_state",
        ),
        CheckConstraint(
            "risk IN ('low', 'medium', 'high', 'critical')",
            name="ck_task_risk",
        ),
        CheckConstraint(
            "autonomy IN ('a0', 'a1', 'a2', 'a3')",
            name="ck_task_autonomy",
        ),
        CheckConstraint(
            "formality IN ('l0', 'l1', 'l2')",
            name="ck_task_formality",
        ),
        CheckConstraint(
            "archived_at IS NOT NULL "
            "OR (state IN ('in_progress', 'in_review') "
            "AND assignee_participant_id IS NOT NULL) "
            "OR (state NOT IN ('in_progress', 'in_review'))",
            name="ck_task_active_assignee",
        ),
        CheckConstraint("version >= 1", name="ck_task_version_positive"),
        CheckConstraint(
            "parent_task_id IS NULL OR parent_task_id <> id",
            name="ck_task_parent_not_self",
        ),
        UniqueConstraint("project_id", "number", name="uq_task_project_number"),
        Index("ix_task_project_state", "project_id", "state"),
        Index("ix_task_direction", "direction_id"),
        Index("ix_task_parent", "parent_task_id"),
        CheckConstraint(
            "spec_state IS NULL OR spec_state IN ('empty','draft','discussing','returned','approved')",
            name="ck_task_spec_state",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    state: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'idea'")
    )
    risk: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'low'")
    )
    autonomy: Mapped[str] = mapped_column(
        String(8), nullable=False, server_default=text("'a1'")
    )
    formality: Mapped[str] = mapped_column(
        String(8), nullable=False, server_default=text("'l1'")
    )
    assignee_participant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="SET NULL"),
        nullable=True,
    )
    direction_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("direction.id", ondelete="SET NULL"),
        nullable=True,
    )
    parent_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
    )
    # NULL keeps the historic latest-revision workflow until explicit opt-in.
    spec_state: Mapped[str | None] = mapped_column(String(16))
    working_spec_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("spec_revision.id", name="fk_task_working_spec", use_alter=True),
    )
    approved_spec_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("spec_revision.id", name="fk_task_approved_spec", use_alter=True),
    )
    management_origin: Mapped[dict | None] = mapped_column(JSONB)
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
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
    done_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    archived_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
