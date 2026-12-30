"""Project ideas: an incubator of initiatives, separate from tasks.

An idea is never a task and never becomes an assignment by itself. The
``status`` follows the agreed concept lifecycle (new → discussing → matured →
strategic decision: accepted / deferred / rejected; deferred and rejected stay
in the archive and may be reopened). Only an explicit decision of an
authorized participant links an accepted idea to a task of the same project.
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

IDEA_STATUSES = ("new", "discussing", "matured", "accepted", "deferred", "rejected")
ARCHIVED_IDEA_STATUSES = ("deferred", "rejected")
IDEA_TITLE_MAX = 300
IDEA_CATEGORY_MAX = 64


class Idea(Base):
    __tablename__ = "idea"
    __table_args__ = (
        CheckConstraint(
            "status IN ('new', 'discussing', 'matured', 'accepted', "
            "'deferred', 'rejected')",
            name="ck_idea_status",
        ),
        CheckConstraint("version >= 1", name="ck_idea_version_positive"),
        UniqueConstraint("project_id", "number", name="uq_idea_project_number"),
        Index("ix_idea_project_status", "project_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(IDEA_TITLE_MAX), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    category: Mapped[str | None] = mapped_column(String(IDEA_CATEGORY_MAX), nullable=True)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'new'")
    )
    author_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    linked_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
    )
    decision_note: Mapped[str | None] = mapped_column(Text, nullable=True)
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
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )


class IdeaMessage(Base):
    __tablename__ = "idea_message"
    __table_args__ = (
        Index("ix_idea_message_idea", "idea_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    idea_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("idea.id", ondelete="CASCADE"), nullable=False
    )
    author_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    body: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class IdeaDecision(Base):
    """Append-only history of consideration outcomes of an idea.

    Every recorded outcome (including an explicit return to discussion) adds a
    row, so a previous decision — status, reason, linked task, author and time
    — is preserved even after the idea is reopened and decided again.
    """

    __tablename__ = "idea_decision"
    __table_args__ = (
        CheckConstraint(
            "status IN ('matured', 'accepted', 'deferred', 'rejected', 'discussing')",
            name="ck_idea_decision_status",
        ),
        Index("ix_idea_decision_idea", "idea_id", "decided_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    idea_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("idea.id", ondelete="CASCADE"), nullable=False
    )
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    linked_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
    )
    decided_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    decided_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )
