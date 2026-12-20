"""Authoritative acceptance criteria (ТЗ-03 stage C).

Revision ID: 0015_authority_criteria
Revises: 0014_gateway_hardening
Create Date: 2026-12-14

Moves the acceptance-criteria set from the mutable submission payload into the
append-only ``spec_revision`` row. Adds a server-owned ``verified_by_server``
marker to evidence and a ``supersedes_id`` link so a contradiction can be
resolved by appending a new row (history is never deleted).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0015_authority_criteria"
down_revision: str | None = "0014_gateway_hardening"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "spec_revision",
        sa.Column(
            "criteria",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=True,
        ),
    )

    op.add_column(
        "evidence",
        sa.Column(
            "verified_by_server",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
    )
    op.add_column(
        "evidence",
        sa.Column(
            "supersedes_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_evidence_supersedes",
        "evidence",
        "evidence",
        ["supersedes_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_evidence_submission_criterion",
        "evidence",
        ["submission_id", "criterion"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_evidence_submission_criterion", table_name="evidence"
    )
    op.drop_constraint(
        "fk_evidence_supersedes", "evidence", type_="foreignkey"
    )
    op.drop_column("evidence", "supersedes_id")
    op.drop_column("evidence", "verified_by_server")
    op.drop_column("spec_revision", "criteria")
