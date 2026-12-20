"""Opt-in local ChatGPT account binding. Preserve existing providers."""
from alembic import op
import sqlalchemy as sa

revision = "0025_chat_plan"
down_revision = "0024_team"


def upgrade():
    if not sa.inspect(op.get_bind()).has_table("chat_plan"):
        op.create_table(
            "chat_plan",
            sa.Column("provider_id", sa.Uuid(), sa.ForeignKey("model_provider.id"), primary_key=True),
            sa.Column("project_id", sa.Uuid(), sa.ForeignKey("project.id"), nullable=False, unique=True),
            sa.Column("colleague_id", sa.Uuid(), sa.ForeignKey("colleague.id"), nullable=False, unique=True),
            sa.Column("owner_id", sa.Uuid(), sa.ForeignKey("participant.id"), nullable=False),
            sa.Column("host_id", sa.Uuid(), nullable=False),
            sa.Column("pending", sa.Text()),
            sa.Column("credentials", sa.Text()),
            sa.Column("consent_at", sa.DateTime(timezone=True)),
        )
    op.drop_constraint("ck_model_provider_kind", "model_provider", type_="check")
    op.create_check_constraint("ck_model_provider_kind", "model_provider",
                               "kind IN ('openai_compatible', 'chatgpt_plan')")


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM model_provider WHERE kind='chatgpt_plan')")):
        raise RuntimeError("Retain ChatGPT plan registrations")
    op.drop_constraint("ck_model_provider_kind", "model_provider", type_="check")
    op.create_check_constraint("ck_model_provider_kind", "model_provider", "kind IN ('openai_compatible')")
    # Keep the empty table for the next upgrade.
