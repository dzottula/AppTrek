"""KNOW-02.2 knowledge foundation: catalog fields and document links.

Revision ID: 0049_knowledge_foundation
Revises: 0048_shared_management_roles
Create Date: 2026-12-31

Extends the existing project document subsystem (no second subsystem):
``document`` gains the knowledge catalog fields ``category``, ``status``,
``summary``, ``tags`` and ``updated_at``; a new ``document_link`` table records
document-to-document links. Archiving is expressed through ``status``, never
through physical moves or deletions. The upgrade is additive; existing rows
default to ``main``/``draft`` with empty tags and keep their creation time as
``updated_at``. The downgrade drops only the columns and the table added here.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0049_knowledge_foundation"
down_revision: str | None = "0048_shared_management_roles"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "document",
        sa.Column(
            "category",
            sa.String(length=32),
            nullable=False,
            server_default=sa.text("'main'"),
        ),
    )
    op.add_column(
        "document",
        sa.Column(
            "status",
            sa.String(length=32),
            nullable=False,
            server_default=sa.text("'draft'"),
        ),
    )
    op.add_column("document", sa.Column("summary", sa.Text(), nullable=True))
    op.add_column(
        "document",
        sa.Column(
            "tags",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
    )
    op.add_column(
        "document",
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    # Existing documents keep their creation time as the last-change time.
    op.execute("UPDATE document SET updated_at = created_at")
    op.create_check_constraint(
        "ck_document_category",
        "document",
        "category IN ('main', 'concept', 'decision', 'reference')",
    )
    op.create_check_constraint(
        "ck_document_status",
        "document",
        "status IN ('draft', 'approved', 'archived')",
    )
    op.create_index(
        "ix_document_tags_gin",
        "document",
        ["tags"],
        postgresql_using="gin",
    )

    op.create_table(
        "document_link",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "from_document_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column(
            "to_document_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["from_document_id"], ["document.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["to_document_id"], ["document.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "from_document_id <> to_document_id",
            name="ck_document_link_not_self",
        ),
        sa.UniqueConstraint(
            "from_document_id", "to_document_id", name="uq_document_link_pair"
        ),
    )
    op.create_index(
        "ix_document_link_from", "document_link", ["from_document_id"]
    )
    op.create_index("ix_document_link_to", "document_link", ["to_document_id"])


def downgrade() -> None:
    op.drop_index("ix_document_link_to", table_name="document_link")
    op.drop_index("ix_document_link_from", table_name="document_link")
    op.drop_table("document_link")
    op.drop_index("ix_document_tags_gin", table_name="document")
    op.drop_constraint("ck_document_status", "document", type_="check")
    op.drop_constraint("ck_document_category", "document", type_="check")
    op.drop_column("document", "updated_at")
    op.drop_column("document", "tags")
    op.drop_column("document", "summary")
    op.drop_column("document", "status")
    op.drop_column("document", "category")
