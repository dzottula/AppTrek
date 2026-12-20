"""Singleton instance-wide settings, including the installation stop switch.

The table holds exactly one row (``id = 1``). The stop switch lives in
PostgreSQL only; there is no Redis or external coordinator (ADR-027/052).
"""

import uuid
from datetime import datetime

from sqlalchemy import Boolean, CheckConstraint, DateTime, ForeignKey, Integer, Text, func, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

STOP_SCOPES = ("installation", "project", "participant")


class InstanceSettings(Base):
    __tablename__ = "instance_settings"
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_instance_settings_singleton"),
    )

    id: Mapped[int] = mapped_column(
        Integer, primary_key=True, server_default=text("1")
    )
    stopped_all: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    stopped_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="SET NULL"),
        nullable=True,
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )
