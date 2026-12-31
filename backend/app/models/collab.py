"""Collaboration artefacts: discussions, messages, proposals, decisions, votes.

``message_revision`` and ``decision`` are append-only. The database enforces
this with triggers (migration ``0004_collab``); the application never updates or
deletes these rows. A message edit appends a new revision and keeps every old
body addressable by its number.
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

PROPOSAL_STATUSES = ("open", "accepted", "rejected", "deferred")
DECISION_KINDS = ("accept", "reject")


class Discussion(Base):
    __tablename__ = "discussion"
    kind: Mapped[str] = mapped_column(String(16), nullable=False, server_default=text("'ordinary'"))
    __table_args__ = (
        CheckConstraint("version >= 1", name="ck_discussion_version_positive"),
        CheckConstraint(
            "kind IN ('ordinary', 'task_management') "
            "OR (task_id IS NULL AND kind IN ('management', 'strategy', 'secretary'))",
            name="ck_discussion_kind",
        ),
        Index("uq_discussion_management_project", "project_id", unique=True,
              postgresql_where=text("kind = 'management'")),
        Index("uq_discussion_strategy_project", "project_id", unique=True,
              postgresql_where=text("kind = 'strategy'")),
        Index("uq_discussion_task_management", "task_id", unique=True,
              postgresql_where=text("kind = 'task_management'")),
        Index("ix_discussion_project", "project_id"),
        Index("ix_discussion_task", "task_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    # A discussion may stand alone or be attached to a specific task.
    task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("task.id", ondelete="SET NULL"),
        nullable=True,
    )
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    archived_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )


class Message(Base):
    __tablename__ = "message"
    __table_args__ = (
        UniqueConstraint("discussion_id", "number", name="uq_message_discussion_number"),
        CheckConstraint("number >= 1", name="ck_message_number_positive"),
        CheckConstraint(
            "current_revision_number >= 1",
            name="ck_message_current_revision_positive",
        ),
        Index("ix_message_discussion", "discussion_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    discussion_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False
    )
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    author_participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    # The body mirrors the current revision; history lives in message_revision.
    body: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    current_revision_number: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    # Non-sensitive structured metadata (e.g. which colleague/run produced an
    # AI message). Bodies and prompts are never stored here.
    meta: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    moderated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    moderated_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=True
    )
    moderation_reason: Mapped[str | None] = mapped_column(
        String(255), nullable=True
    )
    hidden_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class MessageRevision(Base):
    __tablename__ = "message_revision"
    __table_args__ = (
        UniqueConstraint("message_id", "number", name="uq_message_revision_number"),
        CheckConstraint("number >= 1", name="ck_message_revision_number_positive"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    message_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("message.id", ondelete="CASCADE"), nullable=False
    )
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    edited_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Proposal(Base):
    __tablename__ = "proposal"
    document_change: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    management_action: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    management_result: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    __table_args__ = (
        CheckConstraint(
            "status IN ('open', 'accepted', 'rejected', 'deferred')",
            name="ck_proposal_status",
        ),
        Index("ix_proposal_discussion", "discussion_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    discussion_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False
    )
    message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("message.id", ondelete="SET NULL"),
        nullable=True,
    )
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'open'")
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    decided_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class Decision(Base):
    __tablename__ = "decision"
    __table_args__ = (
        CheckConstraint(
            "decision IN ('accept', 'reject')", name="ck_decision_kind"
        ),
        # Exactly one active decision per proposal; a second one is rejected.
        UniqueConstraint("proposal_id", name="uq_decision_proposal"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    proposal_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("proposal.id", ondelete="CASCADE"), nullable=False
    )
    decision: Mapped[str] = mapped_column(String(16), nullable=False)
    rationale: Mapped[str] = mapped_column(Text, nullable=False)
    decided_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class TaskVote(Base):
    __tablename__ = "task_vote"
    __table_args__ = (
        UniqueConstraint(
            "task_id", "participant_id", name="uq_task_vote_task_participant"
        ),
        CheckConstraint("weight >= 1", name="ck_task_vote_weight_positive"),
        Index("ix_task_vote_task", "task_id"),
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
    weight: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
