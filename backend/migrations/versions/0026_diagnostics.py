"""Operation observations and staged ChatGPT connection."""
from alembic import op
import sqlalchemy as sa

revision = "0026_diagnostics"
down_revision = "0025_chat_plan"


def upgrade():
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("operation_observation"):
        op.create_table("operation_observation",
            sa.Column("id", sa.Uuid, primary_key=True),
            sa.Column("at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.clock_timestamp()),
            sa.Column("operation_id", sa.Uuid, nullable=False),
            *[sa.Column(name, sa.Uuid) for name in ("owner_id", "project_id", "provider_id", "model_run_id")],
            sa.Column("source", sa.String(24), nullable=False),
            sa.Column("stage", sa.String(64), nullable=False),
            sa.Column("outcome", sa.String(16), nullable=False),
            sa.Column("code", sa.String(80)),
            sa.Column("duration_ms", sa.Integer),
            sa.Column("http_status", sa.Integer))
        op.create_index("ix_obs_owner_time", "operation_observation", ["owner_id", "at", "id"])
        op.create_index("ix_obs_operation", "operation_observation", ["operation_id", "at"])
        op.create_index("ix_obs_run", "operation_observation", ["model_run_id"])
        op.create_index("ix_obs_time", "operation_observation", ["at"])
    if not inspector.has_table("plan_login"):
        op.create_table("plan_login",
            sa.Column("project_id", sa.Uuid, primary_key=True),
            *[sa.Column(name, sa.Uuid, nullable=False) for name in ("owner_id", "host_id", "operation_id")],
            sa.Column("pending", sa.String),
            sa.Column("credentials", sa.String),
            sa.Column("session_id", sa.Uuid),
            sa.Column("expires", sa.DateTime(timezone=True)))


def downgrade():
    # Earlier versions ignore both additive tables. Preserve history on rollback.
    pass
