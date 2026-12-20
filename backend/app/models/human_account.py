"""Human authentication account (1:1 with a human participant)."""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, func, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class HumanAccount(Base):
    __tablename__ = "human_account"
    __table_args__ = (
        # Case-insensitive uniqueness: emails are always normalized to
        # lowercase before storage, and this index additionally enforces it.
        Index("uq_human_account_email_lower", text("lower(email)"), unique=True),
    )

    participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="CASCADE"),
        primary_key=True,
    )
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    # Encrypted TOTP secret (Fernet token) or NULL until enrollment completes.
    totp_secret: Mapped[str | None] = mapped_column(String(512), nullable=True)
    totp_enabled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    failed_login_count: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("0")
    )
    locked_until: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_login_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    @property
    def totp_enabled(self) -> bool:
        return self.totp_enabled_at is not None
