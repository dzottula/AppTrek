"""Store immutable project plan revisions and decisions."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0040_management_plan"
down_revision = "0039_management_consultation"


def upgrade():
    op.create_table(
        "management_plan_revision",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("project_id", sa.Uuid(), sa.ForeignKey("project.id"), nullable=False),
        sa.Column("consultation_id", sa.Uuid(), sa.ForeignKey("management_consultation.id"), nullable=False, unique=True),
        sa.Column("parent_id", sa.Uuid(), sa.ForeignKey("management_plan_revision.id")),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("content", postgresql.JSONB(), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("uq_management_plan_number", "management_plan_revision", ["project_id", "number"], unique=True)
    op.create_table(
        "management_plan_progress",
        sa.Column("project_id", sa.Uuid(), sa.ForeignKey("project.id"), primary_key=True),
        sa.Column("revision_id", sa.Uuid(), sa.ForeignKey("management_plan_revision.id"), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("current_stage_id", sa.Uuid()),
        sa.Column("completed", postgresql.JSONB(), nullable=False),
    )
    op.create_table(
        "management_decision",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("revision_id", sa.Uuid(), sa.ForeignKey("management_plan_revision.id"), nullable=False),
        sa.Column("actor_id", sa.Uuid(), sa.ForeignKey("participant.id"), nullable=False),
        sa.Column("operation", sa.String(24), nullable=False),
        sa.Column("outcome", sa.String(24), nullable=False),
        sa.Column("progress_version", sa.Integer(), nullable=False),
        sa.Column("subject_hash", sa.String(64), nullable=False),
        sa.Column("facts", postgresql.JSONB(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("uq_management_decision_subject", "management_decision",
                    ["revision_id", "operation", "progress_version"], unique=True)
    for table in ("management_plan_revision", "management_decision"):
        op.execute(f"CREATE TRIGGER trg_{table}_append_only BEFORE UPDATE OR DELETE ON {table} "
                   "FOR EACH ROW EXECUTE FUNCTION apptrek_forbid_mutation()")


def downgrade():
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM management_plan_revision) THEN
            RAISE EXCEPTION 'Cannot downgrade with management plan history';
        END IF;
    END $$""")
    op.drop_table("management_decision")
    op.drop_table("management_plan_progress")
    op.drop_table("management_plan_revision")
