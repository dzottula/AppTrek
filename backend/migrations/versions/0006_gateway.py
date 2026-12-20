"""Model Gateway: providers, model configs, colleagues, runs and budgets.

Revision ID: 0006_gateway
Revises: 0005_pipeline
Create Date: 2026-12-12

Stage 1 of ТЗ-03. Provider API keys are stored as Fernet ciphertext only.
``colleague_revision`` is append-only and reuses the mutation guard created in
``0003_domain``: changing a colleague's model appends a new revision while the
permanent ``colleague.id`` never changes (ADR-050).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0006_gateway"
down_revision: str | None = "0005_pipeline"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APPEND_ONLY_TABLES = ("colleague_revision",)


def upgrade() -> None:
    op.create_table(
        "model_provider",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column(
            "kind",
            sa.String(length=32),
            server_default=sa.text("'openai_compatible'"),
            nullable=False,
        ),
        sa.Column("base_url", sa.String(length=500), nullable=False),
        sa.Column("api_key_encrypted", sa.String(length=1024), nullable=True),
        sa.Column(
            "timeout_seconds",
            sa.Integer(),
            server_default=sa.text("30"),
            nullable=False,
        ),
        sa.Column(
            "max_output_tokens",
            sa.Integer(),
            server_default=sa.text("1024"),
            nullable=False,
        ),
        sa.Column(
            "is_enabled",
            sa.Boolean(),
            server_default=sa.text("true"),
            nullable=False,
        ),
        sa.Column(
            "created_by", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "kind IN ('openai_compatible')", name="ck_model_provider_kind"
        ),
        sa.CheckConstraint(
            "timeout_seconds > 0", name="ck_model_provider_timeout_positive"
        ),
        sa.CheckConstraint(
            "max_output_tokens > 0",
            name="ck_model_provider_max_tokens_positive",
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("name"),
    )

    op.create_table(
        "model_config",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "provider_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("model_id", sa.String(length=255), nullable=False),
        sa.Column("display_name", sa.String(length=200), nullable=False),
        sa.Column(
            "capabilities",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        sa.Column(
            "context_window",
            sa.Integer(),
            server_default=sa.text("8192"),
            nullable=False,
        ),
        sa.Column(
            "is_default",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column(
            "is_enabled",
            sa.Boolean(),
            server_default=sa.text("true"),
            nullable=False,
        ),
        sa.Column(
            "cost_input_per_1k",
            sa.Numeric(precision=18, scale=6),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "cost_output_per_1k",
            sa.Numeric(precision=18, scale=6),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "currency",
            sa.String(length=3),
            server_default=sa.text("'USD'"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "context_window > 0", name="ck_model_config_context_positive"
        ),
        sa.CheckConstraint(
            "cost_input_per_1k >= 0",
            name="ck_model_config_cost_input_nonnegative",
        ),
        sa.CheckConstraint(
            "cost_output_per_1k >= 0",
            name="ck_model_config_cost_output_nonnegative",
        ),
        sa.ForeignKeyConstraint(
            ["provider_id"], ["model_provider.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "provider_id", "model_id", name="uq_model_config_provider_model"
        ),
    )
    op.create_index(
        "ix_model_config_provider", "model_config", ["provider_id"]
    )

    op.create_table(
        "colleague",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("handle", sa.String(length=32), nullable=False),
        sa.Column("portrait_path", sa.String(length=500), nullable=True),
        sa.Column("role", sa.String(length=32), nullable=False),
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'active'"),
            nullable=False,
        ),
        sa.Column(
            "created_by", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "role IN ('system_secretary', 'developer', 'reviewer')",
            name="ck_colleague_role",
        ),
        sa.CheckConstraint(
            "status IN ('active', 'disabled')", name="ck_colleague_status"
        ),
        sa.CheckConstraint(
            "handle ~ '^[a-z0-9_.-]{3,32}$'", name="ck_colleague_handle"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("handle"),
    )

    op.create_table(
        "colleague_revision",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "colleague_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("revision_number", sa.Integer(), nullable=False),
        sa.Column("persona_text", sa.Text(), nullable=False),
        sa.Column(
            "model_config_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "temperature",
            sa.Numeric(precision=4, scale=3),
            server_default=sa.text("0.7"),
            nullable=False,
        ),
        sa.Column(
            "max_tokens",
            sa.Integer(),
            server_default=sa.text("1024"),
            nullable=False,
        ),
        sa.Column(
            "created_by", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "revision_number >= 1",
            name="ck_colleague_revision_number_positive",
        ),
        sa.CheckConstraint(
            "max_tokens > 0", name="ck_colleague_revision_max_tokens_positive"
        ),
        sa.CheckConstraint(
            "temperature >= 0 AND temperature <= 2",
            name="ck_colleague_revision_temperature_range",
        ),
        sa.ForeignKeyConstraint(
            ["colleague_id"], ["colleague.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["model_config_id"], ["model_config.id"], ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "colleague_id",
            "revision_number",
            name="uq_colleague_revision_number",
        ),
    )
    op.create_index(
        "ix_colleague_revision_colleague",
        "colleague_revision",
        ["colleague_id"],
    )

    op.create_table(
        "model_run",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "colleague_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("purpose", sa.String(length=16), nullable=False),
        sa.Column(
            "provider_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("requested_model_id", sa.String(length=255), nullable=False),
        sa.Column(
            "actual_model_id",
            sa.String(length=255),
            server_default=sa.text("'unknown'"),
            nullable=False,
        ),
        sa.Column(
            "config_revision_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
        sa.Column("prompt_tokens", sa.Integer(), nullable=True),
        sa.Column("completion_tokens", sa.Integer(), nullable=True),
        sa.Column(
            "cost_amount",
            sa.Numeric(precision=18, scale=6),
            nullable=True,
        ),
        sa.Column("currency", sa.String(length=3), nullable=True),
        sa.Column("latency_ms", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column("request_fingerprint", sa.String(length=64), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "purpose IN ('chat', 'proposal', 'summary', 'review')",
            name="ck_model_run_purpose",
        ),
        sa.CheckConstraint(
            "status IN ('ok', 'error', 'timeout', 'blocked')",
            name="ck_model_run_status",
        ),
        sa.ForeignKeyConstraint(
            ["colleague_id"], ["colleague.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["provider_id"], ["model_provider.id"], ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["config_revision_id"],
            ["colleague_revision.id"],
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_model_run_created_at", "model_run", ["created_at"])
    op.create_index("ix_model_run_project", "model_run", ["project_id"])
    op.create_index("ix_model_run_colleague", "model_run", ["colleague_id"])

    op.create_table(
        "model_budget",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("scope", sa.String(length=16), nullable=False),
        sa.Column("scope_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "period",
            sa.String(length=16),
            server_default=sa.text("'monthly'"),
            nullable=False,
        ),
        sa.Column(
            "limit_amount",
            sa.Numeric(precision=18, scale=6),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "spent_amount",
            sa.Numeric(precision=18, scale=6),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "currency",
            sa.String(length=3),
            server_default=sa.text("'USD'"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "scope IN ('installation', 'project')", name="ck_model_budget_scope"
        ),
        sa.CheckConstraint(
            "period IN ('monthly')", name="ck_model_budget_period"
        ),
        sa.CheckConstraint(
            "limit_amount >= 0", name="ck_model_budget_limit_nonnegative"
        ),
        sa.CheckConstraint(
            "spent_amount >= 0", name="ck_model_budget_spent_nonnegative"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "uq_model_budget_installation_period",
        "model_budget",
        ["scope", "period"],
        unique=True,
        postgresql_where=sa.text("scope_id IS NULL"),
    )
    op.create_index(
        "uq_model_budget_project_period",
        "model_budget",
        ["scope", "scope_id", "period"],
        unique=True,
        postgresql_where=sa.text("scope_id IS NOT NULL"),
    )

    # --- Append-only protection (reuses 0003 function) ----------------------
    for table in APPEND_ONLY_TABLES:
        op.execute(
            f"CREATE TRIGGER trg_{table}_append_only "
            f"BEFORE UPDATE OR DELETE ON {table} "
            f"FOR EACH ROW EXECUTE FUNCTION apptrek_forbid_mutation();"
        )


def downgrade() -> None:
    for table in APPEND_ONLY_TABLES:
        op.execute(f"DROP TRIGGER IF EXISTS trg_{table}_append_only ON {table};")

    op.drop_index(
        "uq_model_budget_project_period", table_name="model_budget"
    )
    op.drop_index(
        "uq_model_budget_installation_period", table_name="model_budget"
    )
    op.drop_table("model_budget")
    op.drop_index("ix_model_run_colleague", table_name="model_run")
    op.drop_index("ix_model_run_project", table_name="model_run")
    op.drop_index("ix_model_run_created_at", table_name="model_run")
    op.drop_table("model_run")
    op.drop_index(
        "ix_colleague_revision_colleague", table_name="colleague_revision"
    )
    op.drop_table("colleague_revision")
    op.drop_table("colleague")
    op.drop_index("ix_model_config_provider", table_name="model_config")
    op.drop_table("model_config")
    op.drop_table("model_provider")
