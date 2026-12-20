"""Publication provenance, manual claim and bounded waiting (ТЗ-03 A).

Revision ID: 0013_publication_provenance
Revises: 0012_publication_reconcile
Create Date: 2026-12-13

Adds the immutable snapshot a publication is verified against (reviewed head,
repository and base branch at creation), the ancestry proof, the claim state and
the polling deadline. Existing rows are backfilled from the current binding and
``head_sha`` so they keep their meaning.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0013_publication_provenance"
down_revision: str | None = "0012_publication_reconcile"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "publication",
        sa.Column(
            "assignment_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.add_column(
        "publication",
        sa.Column(
            "spec_revision_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.add_column(
        "publication",
        sa.Column("reviewed_head_sha", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "publication",
        sa.Column("repo_full_name", sa.String(length=512), nullable=True),
    )
    op.add_column(
        "publication",
        sa.Column(
            "base_branch_snapshot", sa.String(length=255), nullable=True
        ),
    )
    op.add_column(
        "publication",
        sa.Column("base_sha_at_create", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "publication",
        sa.Column("base_sha_at_confirm", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "publication",
        sa.Column(
            "ancestry_proof",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=True,
        ),
    )
    op.add_column(
        "publication",
        sa.Column(
            "deadline_at",
            sa.DateTime(timezone=True),
            nullable=True,
        ),
    )
    op.add_column(
        "publication",
        sa.Column("reason", sa.String(length=2000), nullable=True),
    )
    op.create_foreign_key(
        "fk_publication_assignment",
        "publication",
        "assignment",
        ["assignment_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_foreign_key(
        "fk_publication_spec_revision",
        "publication",
        "spec_revision",
        ["spec_revision_id"],
        ["id"],
        ondelete="SET NULL",
    )

    # Backfill: a legacy publication was verified against ``head_sha``.
    op.execute(
        "UPDATE publication SET reviewed_head_sha = head_sha, "
        "base_branch_snapshot = base_branch "
        "WHERE reviewed_head_sha IS NULL"
    )
    op.execute(
        "UPDATE publication SET repo_full_name = rb.owner || '/' || rb.name "
        "FROM repository_binding rb "
        "WHERE rb.project_id = publication.project_id "
        "AND publication.repo_full_name IS NULL"
    )
    op.execute(
        "UPDATE publication SET deadline_at = "
        "CASE WHEN state = 'confirmed' THEN confirmed_at "
        "ELSE now() + interval '24 hours' END "
        "WHERE deadline_at IS NULL"
    )

    op.drop_constraint(
        "ck_publication_state", "publication", type_="check"
    )
    op.create_check_constraint(
        "ck_publication_state",
        "publication",
        "state IN ('pending', 'claimed', 'confirmed', "
        "'needs_attention', 'reconcile_failed')",
    )
    op.drop_constraint(
        "ck_publication_method", "publication", type_="check"
    )
    op.create_check_constraint(
        "ck_publication_method",
        "publication",
        "method IN ('github_confirmed', 'manual', "
        "'manual_confirmation', 'manual_claim')",
    )


def downgrade() -> None:
    # Fold the new vocabulary back into the previous one before restoring the
    # narrower constraints.
    op.execute(
        "UPDATE publication SET state = 'pending' WHERE state = 'claimed'"
    )
    op.execute(
        "UPDATE publication SET state = 'reconcile_failed' "
        "WHERE state = 'needs_attention'"
    )
    op.execute(
        "UPDATE publication SET method = 'manual' "
        "WHERE method = 'manual_claim'"
    )
    op.drop_constraint(
        "ck_publication_method", "publication", type_="check"
    )
    op.create_check_constraint(
        "ck_publication_method",
        "publication",
        "method IN ('github_confirmed', 'manual', 'manual_confirmation')",
    )
    op.drop_constraint(
        "ck_publication_state", "publication", type_="check"
    )
    op.create_check_constraint(
        "ck_publication_state",
        "publication",
        "state IN ('pending', 'confirmed', 'reconcile_failed')",
    )
    op.drop_constraint(
        "fk_publication_spec_revision", "publication", type_="foreignkey"
    )
    op.drop_constraint(
        "fk_publication_assignment", "publication", type_="foreignkey"
    )
    op.drop_column("publication", "reason")
    op.drop_column("publication", "deadline_at")
    op.drop_column("publication", "ancestry_proof")
    op.drop_column("publication", "base_sha_at_confirm")
    op.drop_column("publication", "base_sha_at_create")
    op.drop_column("publication", "base_branch_snapshot")
    op.drop_column("publication", "repo_full_name")
    op.drop_column("publication", "reviewed_head_sha")
    op.drop_column("publication", "spec_revision_id")
    op.drop_column("publication", "assignment_id")
