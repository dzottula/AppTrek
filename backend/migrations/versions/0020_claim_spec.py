"""Pin the spec seen when acquiring an external assignment.

Existing claims deliberately stay unpinned and require a fresh claim.
"""
import sqlalchemy as sa
from alembic import op

revision = "0020_claim_spec"
down_revision = "0019_colleague_participant"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A rehearsal on an empty database may have retained this column.
    if sa.inspect(op.get_bind()).has_table("assignment") and any(
        column["name"] == "_retained_claim_spec_revision_id"
        for column in sa.inspect(op.get_bind()).get_columns("assignment")
    ):
        op.alter_column("assignment", "_retained_claim_spec_revision_id", new_column_name="claim_spec_revision_id")
        return
    op.add_column(
        "assignment",
        sa.Column(
            "claim_spec_revision_id", sa.Uuid(),
            sa.ForeignKey("spec_revision.id"), nullable=True,
        ),
    )


def downgrade() -> None:
    # Never allow old code to reinterpret live access grants. No DROP or data loss.
    bind = op.get_bind()
    bind.execute(sa.text("LOCK TABLE assignment IN ACCESS EXCLUSIVE MODE"))
    if bind.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM assignment)")):
        raise RuntimeError("downgrade requires an empty assignment table")
    op.alter_column("assignment", "claim_spec_revision_id", new_column_name="_retained_claim_spec_revision_id")
