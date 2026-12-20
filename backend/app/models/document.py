"""Project documents and their append-only revision history.

A document is an identified, project-scoped artefact (for example a Markdown
file imported from the repository or uploaded by a person). Every content change
appends a ``document_revision``; the previous revisions are never rewritten. The
database enforces append-only behaviour with the shared trigger created in
``0003_domain`` (migration ``0007_colleague_runtime``).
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

DOCUMENT_SOURCE_KINDS = ("upload", "git_import")
DOCUMENT_KINDS = ("document", "draft_tz")


class Document(Base):
    __tablename__ = "document"
    __table_args__ = (
        UniqueConstraint("project_id", "key", name="uq_document_project_key"),
        CheckConstraint(
            "source_kind IN ('upload', 'git_import')",
            name="ck_document_source_kind",
        ),
        CheckConstraint(
            "kind IN ('document', 'draft_tz')",
            name="ck_document_kind",
        ),
        Index("ix_document_project", "project_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    key: Mapped[str] = mapped_column(String(255), nullable=False)
    title: Mapped[str] = mapped_column(String(500), nullable=False)
    source_kind: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'upload'")
    )
    # Distinguishes an ordinary project document from an imported draft ТЗ.
    kind: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'document'")
    )
    # Stable keys of documents this one depends on; validated on import.
    dependency_keys: Mapped[list[str]] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    # Groups documents imported together (for example a draft ТЗ package).
    import_batch: Mapped[str | None] = mapped_column(
        String(200), nullable=True
    )
    # Path of the imported file relative to its import root, when applicable.
    path: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class DocumentRevision(Base):
    __tablename__ = "document_revision"
    __table_args__ = (
        UniqueConstraint(
            "document_id", "revision_number", name="uq_document_revision_number"
        ),
        CheckConstraint(
            "revision_number >= 1", name="ck_document_revision_number_positive"
        ),
        Index("ix_document_revision_document", "document_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("document.id", ondelete="CASCADE"), nullable=False
    )
    revision_number: Mapped[int] = mapped_column(Integer, nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    source: Mapped[str] = mapped_column(String(32), nullable=False)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
