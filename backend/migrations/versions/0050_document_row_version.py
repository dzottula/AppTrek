"""KNOW-02.2: document state version for optimistic concurrency control.

Revision ID: 0050_document_row_version
Revises: 0049_knowledge_foundation
Create Date: 2026-12-31

Adds ``document.row_version``: a state version independent of the content
revision number. Every actual change of content, metadata, links or status
increments it in the service layer, under the per-document advisory lock.
The upgrade is additive: existing rows start at 1. The downgrade drops only
the column added here.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0050_document_row_version"
down_revision: str | None = "0049_knowledge_foundation"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "document",
        sa.Column(
            "row_version",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )


def downgrade() -> None:
    op.drop_column("document", "row_version")
