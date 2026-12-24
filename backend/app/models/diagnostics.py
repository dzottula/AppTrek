"""Only structured observations. No payload, headers or exception text."""
import uuid
from datetime import datetime

from sqlalchemy import DateTime, Index, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class Observation(Base):
    __tablename__ = "operation_observation"
    __table_args__ = (
        Index("ix_obs_owner_time", "owner_id", "at", "id"),
        Index("ix_obs_operation", "operation_id", "at"),
        Index("ix_obs_run", "model_run_id"),
        Index("ix_obs_time", "at"),
    )
    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.clock_timestamp())
    operation_id: Mapped[uuid.UUID]
    owner_id: Mapped[uuid.UUID | None]
    project_id: Mapped[uuid.UUID | None]
    provider_id: Mapped[uuid.UUID | None]
    model_run_id: Mapped[uuid.UUID | None]
    source: Mapped[str] = mapped_column(String(24))
    stage: Mapped[str] = mapped_column(String(64))
    outcome: Mapped[str] = mapped_column(String(16))
    code: Mapped[str | None] = mapped_column(String(80))
    duration_ms: Mapped[int | None]
    http_status: Mapped[int | None]


class PlanLogin(Base):
    """Device-code login before binding. ``pending`` and ``credentials`` are only ever ciphertext."""
    __tablename__ = "plan_login"
    project_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    owner_id: Mapped[uuid.UUID]
    host_id: Mapped[uuid.UUID] = mapped_column(default=uuid.uuid4)
    operation_id: Mapped[uuid.UUID] = mapped_column(default=uuid.uuid4)
    pending: Mapped[str | None]
    credentials: Mapped[str | None]
    session_id: Mapped[uuid.UUID | None]
    expires: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
