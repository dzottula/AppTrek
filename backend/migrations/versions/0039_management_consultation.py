"""Persist MGT-01.3 consultation protocol and plan candidate."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0039_management_consultation"
down_revision = "0038_management_chat"


def upgrade():
    op.create_table(
        "management_consultation",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("project.id", ondelete="CASCADE"), nullable=False),
        sa.Column("discussion_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False),
        sa.Column("request_message_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("message.id", ondelete="SET NULL")),
        sa.Column("initiator_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("lead_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("advisor_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("lead_version", sa.Integer(), nullable=False),
        sa.Column("advisor_version", sa.Integer(), nullable=False),
        sa.Column("policy_version", sa.Integer(), nullable=False),
        sa.Column("lead_model_revision_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("colleague_revision.id", ondelete="SET NULL")),
        sa.Column("advisor_model_revision_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("colleague_revision.id", ondelete="SET NULL")),
        sa.Column("base_plan_version", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("state", sa.String(24), nullable=False, server_default="drafting"),
        sa.Column("expected_actor_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("participant.id", ondelete="RESTRICT")),
        sa.Column("clarification_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("draft", postgresql.JSONB()),
        sa.Column("opinion", postgresql.JSONB()),
        sa.Column("clarification", postgresql.JSONB()),
        sa.Column("reply", postgresql.JSONB()),
        sa.Column("final", postgresql.JSONB()),
        sa.Column("source_refs", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("context_snapshot", postgresql.JSONB(), nullable=False, server_default="{}"),
        sa.Column("proposal_hash", sa.String(64)),
        sa.Column("error_code", sa.String(64)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("state IN ('drafting', 'awaiting_opinion', 'awaiting_initiator', 'awaiting_reply', 'awaiting_final', 'proposed', 'blocked', 'cancelled')", name="ck_management_consultation_state"),
        sa.CheckConstraint("clarification_count BETWEEN 0 AND 1", name="ck_management_consultation_clarification"),
    )
    op.create_index("ix_management_consultation_project_created", "management_consultation", ["project_id", "created_at"])
    op.create_index("uq_management_consultation_active_project", "management_consultation", ["project_id"], unique=True,
                    postgresql_where=sa.text("state NOT IN ('proposed', 'blocked', 'cancelled')"))
    op.add_column("colleague_run", sa.Column("management_consultation_id", postgresql.UUID(as_uuid=True),
                                              sa.ForeignKey("management_consultation.id", ondelete="CASCADE")))
    op.add_column("colleague_run", sa.Column("management_step", sa.String(24)))


def downgrade():
    op.drop_column("colleague_run", "management_step")
    op.drop_column("colleague_run", "management_consultation_id")
    op.drop_index("uq_management_consultation_active_project", table_name="management_consultation")
    op.drop_index("ix_management_consultation_project_created", table_name="management_consultation")
    op.drop_table("management_consultation")
