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
# KNOW-01 system knowledge categories: main documents, concepts, decisions
# and reference material.
DOCUMENT_CATEGORIES = ("main", "concept", "decision", "reference")
# Lifecycle status; archiving is a status change, never a physical move.
DOCUMENT_STATUSES = ("draft", "approved", "archived")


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
        CheckConstraint(
            "category IN ('main', 'concept', 'decision', 'reference')",
            name="ck_document_category",
        ),
        CheckConstraint(
            "status IN ('draft', 'approved', 'archived')",
            name="ck_document_status",
        ),
        Index("ix_document_project", "project_id"),
        Index("ix_document_tags_gin", "tags", postgresql_using="gin"),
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
    # KNOW-01 knowledge category (main documents, concepts, decisions, reference).
    category: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'main'")
    )
    # Lifecycle status: draft -> approved -> archived. Archiving never deletes.
    status: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'draft'")
    )
    # Short human-written annotation shown in catalog listings.
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Free-form project-scoped labels used for catalog filtering.
    tags: Mapped[list[str]] = mapped_column(
        JSONB, nullable=False, server_default=text("'[]'::jsonb")
    )
    # State version for optimistic concurrency control, independent of the
    # content revision number: every actual change of content, metadata,
    # links or status increments it (KNOW-01.2).
    row_version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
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
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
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


class DocumentLink(Base):
    """Directed document-to-document link inside one project (KNOW-01).

    A link records that ``from_document`` references ``to_document``. Both
    endpoints must live in the same project; the service layer validates that
    and that a document never links to itself. Task, discussion and
    graph-index links are future extensions, intentionally out of scope here.
    """

    __tablename__ = "document_link"
    __table_args__ = (
        UniqueConstraint(
            "from_document_id", "to_document_id", name="uq_document_link_pair"
        ),
        CheckConstraint(
            "from_document_id <> to_document_id", name="ck_document_link_not_self"
        ),
        Index("ix_document_link_from", "from_document_id"),
        Index("ix_document_link_to", "to_document_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    from_document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("document.id", ondelete="CASCADE"), nullable=False
    )
    to_document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("document.id", ondelete="CASCADE"), nullable=False
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
