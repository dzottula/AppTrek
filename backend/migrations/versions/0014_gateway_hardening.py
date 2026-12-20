"""Gateway hardening: egress, cost/budget and run snapshot (ТЗ-03 B).

Revision ID: 0014_gateway_hardening
Revises: 0013_publication_provenance
Create Date: 2026-12-13

Adds the provider unknown-cost policy, allows an unknown model price to be
represented as ``NULL`` (instead of silently becoming ``0``), records the budget
period and unknown-cost marker on a run, pins the configuration snapshot on a
colleague run, and allows one context manifest per model call (``step``).
Existing rows keep their meaning; the migration only widens nullable columns.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0014_gateway_hardening"
down_revision: str | None = "0013_publication_provenance"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # --- Unknown pricing ----------------------------------------------------
    op.alter_column(
        "model_config",
        "cost_input_per_1k",
        existing_type=sa.Numeric(18, 6),
        nullable=True,
        server_default=None,
    )
    op.alter_column(
        "model_config",
        "cost_output_per_1k",
        existing_type=sa.Numeric(18, 6),
        nullable=True,
        server_default=None,
    )

    op.add_column(
        "model_provider",
        sa.Column(
            "allow_unknown_cost",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
    )
    op.add_column(
        "model_provider",
        sa.Column(
            "unknown_cost_reserve",
            sa.Numeric(18, 6),
            server_default=sa.text("0"),
            nullable=False,
        ),
    )
    op.create_check_constraint(
        "ck_model_provider_unknown_cost_reserve_nonnegative",
        "model_provider",
        "unknown_cost_reserve >= 0",
    )

    op.add_column(
        "model_run",
        sa.Column(
            "cost_unknown",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
    )
    op.add_column(
        "model_run",
        sa.Column("budget_period", sa.String(length=16), nullable=True),
    )

    # --- Colleague run configuration snapshot -------------------------------
    op.add_column(
        "colleague_run",
        sa.Column(
            "revision_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
    )
    op.add_column(
        "colleague_run",
        sa.Column(
            "model_config_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
    )
    op.add_column(
        "colleague_run",
        sa.Column(
            "provider_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
    )
    op.add_column(
        "colleague_run",
        sa.Column("requested_model_id", sa.String(length=255), nullable=True),
    )
    op.add_column(
        "colleague_run",
        sa.Column(
            "params",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
    )
    op.add_column(
        "colleague_run",
        sa.Column("config_hash", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "colleague_run",
        sa.Column(
            "snapshot_at", sa.DateTime(timezone=True), nullable=True
        ),
    )
    op.create_foreign_key(
        "fk_colleague_run_revision",
        "colleague_run",
        "colleague_revision",
        ["revision_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_foreign_key(
        "fk_colleague_run_model_config",
        "colleague_run",
        "model_config",
        ["model_config_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_foreign_key(
        "fk_colleague_run_provider",
        "colleague_run",
        "model_provider",
        ["provider_id"],
        ["id"],
        ondelete="SET NULL",
    )

    # --- Per-call context manifests -----------------------------------------
    op.add_column(
        "context_manifest",
        sa.Column(
            "step",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
    )
    op.add_column(
        "context_manifest",
        sa.Column(
            "breakdown",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
    )
    op.add_column(
        "context_manifest",
        sa.Column(
            "tool_outputs",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
    )
    op.drop_constraint(
        "uq_context_manifest_run", "context_manifest", type_="unique"
    )
    op.create_index(
        "ix_context_manifest_run_step",
        "context_manifest",
        ["run_id", "step"],
    )


def downgrade() -> None:
    op.drop_index("ix_context_manifest_run_step", table_name="context_manifest")
    op.create_unique_constraint(
        "uq_context_manifest_run", "context_manifest", ["run_id"]
    )
    op.drop_column("context_manifest", "tool_outputs")
    op.drop_column("context_manifest", "breakdown")
    op.drop_column("context_manifest", "step")

    op.drop_constraint(
        "fk_colleague_run_provider", "colleague_run", type_="foreignkey"
    )
    op.drop_constraint(
        "fk_colleague_run_model_config", "colleague_run", type_="foreignkey"
    )
    op.drop_constraint(
        "fk_colleague_run_revision", "colleague_run", type_="foreignkey"
    )
    op.drop_column("colleague_run", "snapshot_at")
    op.drop_column("colleague_run", "config_hash")
    op.drop_column("colleague_run", "params")
    op.drop_column("colleague_run", "requested_model_id")
    op.drop_column("colleague_run", "provider_id")
    op.drop_column("colleague_run", "model_config_id")
    op.drop_column("colleague_run", "revision_id")

    op.drop_column("model_run", "budget_period")
    op.drop_column("model_run", "cost_unknown")

    op.drop_constraint(
        "ck_model_provider_unknown_cost_reserve_nonnegative",
        "model_provider",
        type_="check",
    )
    op.drop_column("model_provider", "unknown_cost_reserve")
    op.drop_column("model_provider", "allow_unknown_cost")

    op.alter_column(
        "model_config",
        "cost_output_per_1k",
        existing_type=sa.Numeric(18, 6),
        nullable=False,
        server_default=sa.text("0"),
    )
    op.alter_column(
        "model_config",
        "cost_input_per_1k",
        existing_type=sa.Numeric(18, 6),
        nullable=False,
        server_default=sa.text("0"),
    )
