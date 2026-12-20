"""Draft ТЗ imports: document kind, dependency keys and import batch.

Revision ID: 0017_draft_import
Revises: 0016_harness_tokens
Create Date: 2026-12-14

Adds the metadata needed to import future ТЗ as immutable drafts without
widening scope: an explicit ``kind`` (ordinary document vs. draft ТЗ),
validated ``dependency_keys`` and the ``import_batch`` label. Content itself is
still stored in append-only ``document_revision`` rows; this migration does not
touch existing content or create any assignments, tasks or approvals.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0017_draft_import"
down_revision: str | None = "0016_harness_tokens"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_KINDS = ("document", "draft_tz")


def upgrade() -> None:
    op.add_column(
        "document",
        sa.Column(
            "kind",
            sa.String(length=32),
            server_default=sa.text("'document'"),
            nullable=False,
        ),
    )
    op.add_column(
        "document",
        sa.Column(
            "dependency_keys",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
    )
    op.add_column(
        "document",
        sa.Column(
            "import_batch",
            sa.String(length=200),
            nullable=True,
        ),
    )
    kind_list = ", ".join(f"'{kind}'" for kind in _KINDS)
    op.create_check_constraint(
        "ck_document_kind",
        "document",
        f"kind IN ({kind_list})",
    )


def downgrade() -> None:
    op.drop_constraint("ck_document_kind", "document", type_="check")
    op.drop_column("document", "import_batch")
    op.drop_column("document", "dependency_keys")
    op.drop_column("document", "kind")
