"""Project structure: development directions and semantic task links.

A ``direction`` groups tasks of a project under a short code; it has its own
lifecycle (active/paused/archived) that is independent of the Kanban state of
its tasks. A ``task_link`` is a semantic relation between two tasks of the
same project: a directed ``continuation`` (source precedes target) or a
symmetric ``related`` link stored in canonical UUID order. Neither kind blocks
work — only ``task_dependency`` does.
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
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

DIRECTION_STATES = ("active", "paused", "archived")
TASK_LINK_KINDS = ("continuation", "related")
DIRECTION_CODE_PATTERN = r"^[A-Z][A-Z0-9_-]{0,15}$"


class Direction(Base):
    __tablename__ = "direction"
    __table_args__ = (
        CheckConstraint("state IN ('active', 'paused', 'archived')", name="ck_direction_state"),
        CheckConstraint(
            f"code ~ '{DIRECTION_CODE_PATTERN}'",
            name="ck_direction_code",
        ),
        CheckConstraint("version >= 1", name="ck_direction_version_positive"),
        UniqueConstraint("project_id", "code", name="uq_direction_project_code"),
        Index("ix_direction_project_state", "project_id", "state"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    code: Mapped[str] = mapped_column(String(16), nullable=False)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    state: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'active'")
    )
    origin_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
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
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )


class TaskLink(Base):
    __tablename__ = "task_link"
    __table_args__ = (
        CheckConstraint("source_task_id <> target_task_id", name="ck_task_link_distinct"),
        CheckConstraint(
            "kind IN ('continuation', 'related')", name="ck_task_link_kind"
        ),
        UniqueConstraint(
            "source_task_id",
            "target_task_id",
            "kind",
            name="uq_task_link_pair",
        ),
        Index("ix_task_link_project", "project_id"),
        Index("ix_task_link_source", "source_task_id"),
        Index("ix_task_link_target", "target_task_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    source_task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    target_task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
