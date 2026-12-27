"""Versioned project advisor, independent of task functions."""
from alembic import op
import sqlalchemy as sa

revision = "0037_project_advisor"
down_revision = "0036_archive_consistency"


def upgrade():
    # Downgrades keep assignments intact. PostgreSQL DDL is transactional.
    if "advisor_id" in {c["name"] for c in sa.inspect(op.get_bind()).get_columns("project")}:
        return
    op.add_column("project", sa.Column("advisor_id", sa.UUID(), sa.ForeignKey("participant.id")))
    op.add_column("project", sa.Column("advisor_version", sa.Integer(), nullable=False, server_default="0"))
    op.create_check_constraint("ck_project_distinct_advisor", "project", "advisor_id <> lead_id")
    op.create_check_constraint("ck_project_advisor_version", "project", "advisor_version >= 0")
    op.create_index("ix_project_advisor", "project", ["advisor_id"])


def downgrade():
    # Older applications ignore the additional columns. Preserve assignment history.
    pass
