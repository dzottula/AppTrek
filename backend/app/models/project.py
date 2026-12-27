"""Project model.

Per ADR-020 a project is the boundary of data, membership, policy, context and
working space; there is no separate Workspace entity. The project has exactly
one human owner, a lifecycle status and an optimistic-locking version.
"""

import uuid

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, UuidPrimaryKeyMixin

PROJECT_STATUSES = ("active", "archived")


class Project(UuidPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "project"
    lead_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("participant.id"))
    lead_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    advisor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("participant.id"))
    advisor_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    __table_args__ = (
        CheckConstraint("advisor_id <> lead_id", name="ck_project_distinct_advisor"),
        CheckConstraint("advisor_version >= 0", name="ck_project_advisor_version"),
        Index("ix_project_advisor", "advisor_id"),
        CheckConstraint(
            "status IN ('active', 'archived')",
            name="ck_project_status",
        ),
        Index("ix_project_owner", "owner_participant_id"),
    )

    slug: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    owner_participant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="RESTRICT"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'active'")
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    # Project-level stop switch: blocks task commands in this project only.
    stopped: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    stopped_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
