"""Chat attachments staged on disk and bound to channel messages.

An attachment is uploaded by a project participant before it is referenced
from a message (staged, with an expiry deadline) and then bound to exactly
one message by the send endpoints. Binary payloads live on disk under
``Settings.attachments_dir``; the database keeps metadata only. Text
attachments additionally carry their decoded ``text_content`` inline so the
next pipeline stage can read them without touching the filesystem. This
model is unrelated to ``document``/``document_revision``: attachments are
never published to documents or knowledge.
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
    func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

ATTACHMENT_KINDS = ("image", "text")


class Attachment(Base):
    __tablename__ = "attachment"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('image', 'text')",
            name="ck_attachment_kind",
        ),
        CheckConstraint(
            "size_bytes > 0 AND size_bytes <= 5242880",
            name="ck_attachment_size",
        ),
        CheckConstraint(
            "(kind = 'image' AND text_content IS NULL) "
            "OR (kind = 'text' AND text_content IS NOT NULL)",
            name="ck_attachment_content",
        ),
        # Every row is either bound to a message or still staged with an expiry.
        CheckConstraint(
            "message_id IS NOT NULL OR expires_at IS NOT NULL",
            name="ck_attachment_staged_expiry",
        ),
        Index("ix_attachment_project", "project_id"),
        Index("ix_attachment_message", "message_id"),
        Index("ix_attachment_discussion", "discussion_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    uploader_participant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("message.id", ondelete="SET NULL"),
        nullable=True,
    )
    discussion_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("discussion.id", ondelete="SET NULL"),
        nullable=True,
    )
    # Sanitized original filename; never a server-side path.
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    mime: Mapped[str] = mapped_column(String(100), nullable=False)
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    # Decoded UTF-8 body of a text attachment; never set for images.
    text_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # Staging deadline; cleared when the attachment is bound to a message.
    expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
