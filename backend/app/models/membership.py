"""Membership of a participant in an instance or project scope."""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    String,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

NIL_UUID = "00000000-0000-0000-0000-000000000000"


class Membership(Base):
    functions: Mapped[list[str]] = mapped_column(JSONB, server_default="[]")
    __tablename__ = "membership"
    __table_args__ = (
        CheckConstraint(
            "scope_kind IN ('instance', 'project')",
            name="ck_membership_scope_kind",
        ),
        CheckConstraint(
            "(scope_kind = 'instance' AND scope_id IS NULL) "
            "OR (scope_kind = 'project' AND scope_id IS NOT NULL)",
            name="ck_membership_scope_id",
        ),
        CheckConstraint(
            "role IN ('owner', 'admin', 'member', 'viewer')",
            name="ck_membership_role",
        ),
        Index(
            "uq_membership_scope",
            "participant_id",
            "scope_kind",
            text(f"coalesce(scope_id, '{NIL_UUID}'::uuid)"),
            unique=True,
        ),
        Index(
            "uq_membership_project_owner",
            "scope_id",
            unique=True,
            postgresql_where=text(
                "scope_kind = 'project' AND role = 'owner' "
                "AND archived_at IS NULL"
            ),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="CASCADE"), nullable=False
    )
    scope_kind: Mapped[str] = mapped_column(String(16), nullable=False)
    scope_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("project.id", ondelete="CASCADE"),
        nullable=True,
    )
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    archived_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
