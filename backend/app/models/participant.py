"""Participant identity model.

A single ``participant`` entity represents humans, AI colleagues and the
system principal per ADR-006/ADR-015/ADR-050: a permanent UUID and unique
handle, with a mutable display name.
"""

from sqlalchemy import Boolean, CheckConstraint, String, Text, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, UuidPrimaryKeyMixin

HANDLE_PATTERN = r"^[a-z0-9_.-]{3,32}$"


class Participant(UuidPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "participant"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('human', 'ai', 'system')",
            name="ck_participant_kind",
        ),
        CheckConstraint(
            "handle ~ '^[a-z0-9_.-]{3,32}$'",
            name="ck_participant_handle",
        ),
    )

    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    handle: Mapped[str] = mapped_column(String(32), nullable=False, unique=True)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False)
    # Participant-level stop switch: blocks only this participant's actions.
    stopped: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    stopped_reason: Mapped[str | None] = mapped_column(Text, nullable=True)

    @property
    def is_active(self) -> bool:
        return self.archived_at is None
