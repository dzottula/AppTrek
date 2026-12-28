"""Store the project channel and recoverable model replies."""
import sqlalchemy as sa
from alembic import op

revision = "0038_management_chat"
down_revision = "0037_project_advisor"


def upgrade():
    if "kind" in {c["name"] for c in sa.inspect(op.get_bind()).get_columns("discussion")}:
        return
    op.add_column("discussion", sa.Column("kind", sa.String(16), nullable=False, server_default="ordinary"))
    op.create_check_constraint("ck_discussion_kind", "discussion",
                               "kind = 'ordinary' OR (kind = 'management' AND task_id IS NULL)")
    op.create_index("uq_discussion_management_project", "discussion", ["project_id"],
                    unique=True, postgresql_where=sa.text("kind = 'management'"))
    op.add_column("colleague_run", sa.Column("management_job_id", sa.UUID(),
                                           sa.ForeignKey("job.id", ondelete="SET NULL")))
    op.add_column("colleague_run", sa.Column("dispatch_at", sa.DateTime(timezone=True)))
    op.add_column("model_run", sa.Column("management_run_id", sa.UUID(),
                                         sa.ForeignKey("colleague_run.id", ondelete="CASCADE")))
    op.create_unique_constraint("uq_model_run_management_run", "model_run", ["management_run_id"])
    op.add_column("model_run", sa.Column("management_answer", sa.Text()))


def downgrade():
    # Older application versions expose all discussions to project members.
    if op.get_bind().scalar(sa.text("SELECT 1 FROM discussion WHERE kind = 'management' LIMIT 1")):
        raise RuntimeError("Cannot downgrade while protected management discussions exist")
    op.drop_column("model_run", "management_answer")
    op.drop_column("model_run", "management_run_id")
    op.drop_column("colleague_run", "dispatch_at")
    op.drop_column("colleague_run", "management_job_id")
    op.drop_index("uq_discussion_management_project", table_name="discussion")
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.drop_column("discussion", "kind")
