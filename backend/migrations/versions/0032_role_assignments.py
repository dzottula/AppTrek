"""Versioned assignments. No inferred grants from older credentials."""
from alembic import op
import sqlalchemy as sa

revision = "0032_role_assignments"
down_revision = "0031_provider_runtime"


def upgrade():
    op.add_column("project", sa.Column("lead_id", sa.UUID(), sa.ForeignKey("participant.id")))
    op.add_column("project", sa.Column("lead_version", sa.Integer(), nullable=False, server_default="0"))
    for name in ("api_token", "colleague_run"):
        op.add_column(name, sa.Column("lead_version", sa.Integer()))
    op.add_column("colleague", sa.Column("seat_version", sa.Integer(), nullable=False, server_default="1"))
    op.add_column("colleague", sa.Column("prior_role", sa.String(32)))
    op.create_table("reserved_mention", sa.Column("handle", sa.String(32), primary_key=True),
                    sa.Column("colleague_id", sa.UUID(), sa.ForeignKey("colleague.id"), nullable=False))


def downgrade():
    # Only an empty schema can roll back in place. Never discard an assignment.
    for table in ("project", "colleague", "api_token", "colleague_run", "reserved_mention"):
        op.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE")
        if op.get_bind().scalar(sa.text(f"SELECT EXISTS(SELECT 1 FROM {table})")):
            raise RuntimeError("Restore the matching snapshot to preserve assignment history")
    op.drop_table("reserved_mention")
    for name in ("api_token", "colleague_run", "project"):
        op.drop_column(name, "lead_version")
    op.drop_column("project", "lead_id")
    op.drop_column("colleague", "seat_version")
    op.drop_column("colleague", "prior_role")
