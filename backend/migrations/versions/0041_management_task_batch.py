"""Store proposed task batches, project work keys, stage links and dependencies."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0041_management_task_batch"
down_revision = "0040_management_plan"


def ref(name, table, **options):
    return sa.Column(name, sa.Uuid(), sa.ForeignKey(f"{table}.id"), **options)


def upgrade():
    op.create_table(
        "management_task_batch",
        sa.Column("id", sa.Uuid(), primary_key=True),
        ref("project_id", "project", nullable=False),
        ref("revision_id", "management_plan_revision", nullable=False),
        ref("owner_id", "participant", nullable=False),
        ref("lead_id", "participant", nullable=False),
        sa.Column("lead_version", sa.Integer(), nullable=False),
        sa.Column("policy_version", sa.Integer(), nullable=False),
        sa.Column("progress_version", sa.Integer(), nullable=False),
        sa.Column("state", sa.String(24), nullable=False),
        sa.Column("input", postgresql.JSONB(), nullable=False),
        sa.Column("proposal", postgresql.JSONB()),
        sa.Column("digest", sa.String(64)),
        sa.Column("result", postgresql.JSONB()),
        sa.Column("error_code", sa.String(64)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_management_task_batch_project", "management_task_batch", ["project_id", "created_at"])
    op.create_index("uq_management_task_batch_open", "management_task_batch", ["project_id"],
                    unique=True, postgresql_where=sa.text("state IN ('preparing', 'proposed')"))
    op.create_table(
        "management_work",
        sa.Column("id", sa.Uuid(), primary_key=True),
        ref("project_id", "project", nullable=False),
        ref("task_id", "task", nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
    )
    op.create_index("uq_management_work_task", "management_work", ["project_id", "task_id"], unique=True)
    op.create_table(
        "management_stage_task",
        ref("revision_id", "management_plan_revision", primary_key=True),
        sa.Column("stage_id", sa.Uuid(), primary_key=True),
        ref("work_id", "management_work", primary_key=True),
        ref("spec_id", "spec_revision"),
        ref("batch_id", "management_task_batch", nullable=False),
    )
    op.create_table(
        "task_dependency",
        ref("task_id", "task", primary_key=True),
        ref("predecessor_id", "task", primary_key=True),
        ref("batch_id", "management_task_batch", nullable=False),
        sa.CheckConstraint("task_id <> predecessor_id", name="ck_task_dependency_distinct"),
    )
    op.create_index("ix_task_dependency_predecessor", "task_dependency", ["predecessor_id"])
    op.add_column("colleague_run", ref("management_batch_id", "management_task_batch"))


def downgrade():
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM management_task_batch) THEN
            RAISE EXCEPTION 'Cannot downgrade with management task batch history';
        END IF;
    END $$""")
    op.drop_column("colleague_run", "management_batch_id")
    op.drop_table("task_dependency")
    op.drop_table("management_stage_task")
    op.drop_table("management_work")
    op.drop_table("management_task_batch")
