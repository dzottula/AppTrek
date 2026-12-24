"""Explicit account scope, catalog state and inherited response limits."""
from alembic import op
import sqlalchemy as sa

revision = "0031_provider_runtime"
down_revision = "0030_provider_account"


def upgrade():
    for name in ("runtime_context", "reported_output"):
        op.add_column("model_config", sa.Column(name, sa.Integer()))
    op.add_column("model_config", sa.Column("catalog_present", sa.Boolean()))
    op.add_column("model_config", sa.Column("manual_context", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.execute("UPDATE model_config SET manual_context=true WHERE context_window_declared IS NOT NULL")
    op.add_column("chat_plan", sa.Column("shared_consent", sa.Boolean(), nullable=False, server_default=sa.false()))
    for table, field in (("model_provider", "max_output_tokens"), ("colleague_revision", "max_tokens")):
        op.alter_column(table, field, nullable=True, server_default=None)


def downgrade():
    if op.get_bind().scalar(sa.text(
        "SELECT EXISTS(SELECT 1 FROM chat_plan WHERE shared_consent) OR "
        "EXISTS(SELECT 1 FROM model_provider WHERE max_output_tokens IS NULL) OR "
        "EXISTS(SELECT 1 FROM colleague_revision WHERE max_tokens IS NULL)"
    )):
        raise RuntimeError("Restore the compatible snapshot before reverting inherited limits or consent")
    for table, field in (("model_provider", "max_output_tokens"), ("colleague_revision", "max_tokens")):
        op.alter_column(table, field, nullable=False, server_default=sa.text("1024"))
    op.drop_column("chat_plan", "shared_consent")
    op.drop_column("model_config", "manual_context")
    for name in ("runtime_context", "reported_output"):
        op.drop_column("model_config", name)
    op.drop_column("model_config", "catalog_present")
