"""Versioned project policy.

Revisions are immutable (append-only): changing the policy inserts a new row
with a higher ``version``. The latest row for a project is authoritative.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

MERGE_POLICIES = ("manual", "assisted", "automatic")


class ProjectPolicy(Base):
    __tablename__ = "project_policy"
    __table_args__ = (
        CheckConstraint(
            "merge_policy IN ('manual', 'assisted', 'automatic')",
            name="ck_project_policy_merge_policy",
        ),
        CheckConstraint("version >= 1", name="ck_project_policy_version_positive"),
        UniqueConstraint(
            "project_id", "version", name="uq_project_policy_project_version"
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    rules: Mapped[dict] = mapped_column(JSONB, nullable=False)
    merge_policy: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'assisted'")
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
