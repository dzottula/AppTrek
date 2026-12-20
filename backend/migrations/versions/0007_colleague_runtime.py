"""Documents and colleague runtime (ТЗ-03 stage 2).

Revision ID: 0007_colleague_runtime
Revises: 0006_gateway
Create Date: 2026-12-12

Adds project documents with append-only revisions, runs triggered by
``@``-mentions, bounded context manifests, the tool-call journal and human
approved ``task_proposal`` rows. ``document_revision``, ``context_manifest`` and
``colleague_tool_call`` reuse the ``apptrek_forbid_mutation`` trigger created in
``0003_domain`` so the application cannot rewrite history.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0007_colleague_runtime"
down_revision: str | None = "0006_gateway"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APPEND_ONLY_TABLES = (
    "document_revision",
    "context_manifest",
    "colleague_tool_call",
)


def upgrade() -> None:
    # --- Colleague participant identity + message metadata ------------------
    op.add_column(
        "colleague",
        sa.Column("participant_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_colleague_participant",
        "colleague",
        "participant",
        ["participant_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_colleague_participant", "colleague", ["participant_id"]
    )

    op.add_column(
        "message",
        sa.Column(
            "meta",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
    )

    # --- Documents ----------------------------------------------------------
    op.create_table(
        "document",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("key", sa.String(length=255), nullable=False),
        sa.Column("title", sa.String(length=500), nullable=False),
        sa.Column(
            "source_kind",
            sa.String(length=32),
            server_default=sa.text("'upload'"),
            nullable=False,
        ),
        sa.Column("path", sa.String(length=1000), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "source_kind IN ('upload', 'git_import')",
            name="ck_document_source_kind",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "project_id", "key", name="uq_document_project_key"
        ),
    )
    op.create_index("ix_document_project", "document", ["project_id"])

    op.create_table(
        "document_revision",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("document_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("revision_number", sa.Integer(), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("source", sa.String(length=32), nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "revision_number >= 1",
            name="ck_document_revision_number_positive",
        ),
        sa.ForeignKeyConstraint(
            ["document_id"], ["document.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "document_id",
            "revision_number",
            name="uq_document_revision_number",
        ),
    )
    op.create_index(
        "ix_document_revision_document", "document_revision", ["document_id"]
    )

    # --- Colleague runs -----------------------------------------------------
    op.create_table(
        "colleague_run",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("colleague_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "discussion_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "trigger_message_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "response_message_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'queued'"),
            nullable=False,
        ),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column(
            "steps", sa.Integer(), server_default=sa.text("0"), nullable=False
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'completed', 'blocked', 'failed')",
            name="ck_colleague_run_status",
        ),
        sa.CheckConstraint(
            "steps >= 0", name="ck_colleague_run_steps_nonnegative"
        ),
        sa.ForeignKeyConstraint(
            ["colleague_id"], ["colleague.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["discussion_id"], ["discussion.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["trigger_message_id"], ["message.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["response_message_id"], ["message.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "colleague_id",
            "trigger_message_id",
            name="uq_colleague_run_trigger",
        ),
    )
    op.create_index(
        "ix_colleague_run_project", "colleague_run", ["project_id"]
    )
    op.create_index(
        "ix_colleague_run_colleague", "colleague_run", ["colleague_id"]
    )

    op.create_table(
        "context_manifest",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("run_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "colleague_revision_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "model_config_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column("provider_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("purpose", sa.String(length=16), nullable=False),
        sa.Column(
            "items",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column(
            "dropped_items",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column("token_estimate", sa.Integer(), nullable=False),
        sa.Column("token_limit", sa.Integer(), nullable=False),
        sa.Column(
            "truncated",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "token_estimate >= 0",
            name="ck_context_manifest_token_estimate_nonnegative",
        ),
        sa.CheckConstraint(
            "token_limit > 0",
            name="ck_context_manifest_token_limit_positive",
        ),
        sa.ForeignKeyConstraint(
            ["run_id"], ["colleague_run.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["colleague_revision_id"],
            ["colleague_revision.id"],
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["model_config_id"], ["model_config.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["provider_id"], ["model_provider.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("run_id", name="uq_context_manifest_run"),
    )

    op.create_table(
        "colleague_tool_call",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("run_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("step", sa.Integer(), nullable=False),
        sa.Column("tool_name", sa.String(length=80), nullable=False),
        sa.Column(
            "arguments",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        sa.Column("allowed", sa.Boolean(), nullable=False),
        sa.Column("request_id", sa.String(length=120), nullable=True),
        sa.Column(
            "result", postgresql.JSONB(astext_type=sa.Text()), nullable=True
        ),
        sa.Column("reason_code", sa.String(length=64), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "step >= 1", name="ck_colleague_tool_call_step_positive"
        ),
        sa.ForeignKeyConstraint(
            ["run_id"], ["colleague_run.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_colleague_tool_call_run", "colleague_tool_call", ["run_id"]
    )

    op.create_table(
        "task_proposal",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("colleague_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("run_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "discussion_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column("title", sa.String(length=300), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column(
            "risk",
            sa.String(length=16),
            server_default=sa.text("'low'"),
            nullable=False,
        ),
        sa.Column(
            "autonomy",
            sa.String(length=8),
            server_default=sa.text("'a1'"),
            nullable=False,
        ),
        sa.Column(
            "formality",
            sa.String(length=8),
            server_default=sa.text("'l1'"),
            nullable=False,
        ),
        sa.Column(
            "source_refs",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'open'"),
            nullable=False,
        ),
        sa.Column(
            "created_task_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "decided_by", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "decided_at", sa.DateTime(timezone=True), nullable=True
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "status IN ('open', 'accepted', 'rejected')",
            name="ck_task_proposal_status",
        ),
        sa.CheckConstraint(
            "risk IN ('low', 'medium', 'high', 'critical')",
            name="ck_task_proposal_risk",
        ),
        sa.CheckConstraint(
            "autonomy IN ('a0', 'a1', 'a2', 'a3')",
            name="ck_task_proposal_autonomy",
        ),
        sa.CheckConstraint(
            "formality IN ('l0', 'l1', 'l2')",
            name="ck_task_proposal_formality",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["colleague_id"], ["colleague.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["run_id"], ["colleague_run.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["discussion_id"], ["discussion.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["created_task_id"], ["task.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["decided_by"], ["participant.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_task_proposal_project_status",
        "task_proposal",
        ["project_id", "status"],
    )

    # --- Append-only protection --------------------------------------------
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
        "ix_task_proposal_project_status", table_name="task_proposal"
    )
    op.drop_table("task_proposal")
    op.drop_index(
        "ix_colleague_tool_call_run", table_name="colleague_tool_call"
    )
    op.drop_table("colleague_tool_call")
    op.drop_table("context_manifest")
    op.drop_index("ix_colleague_run_colleague", table_name="colleague_run")
    op.drop_index("ix_colleague_run_project", table_name="colleague_run")
    op.drop_table("colleague_run")
    op.drop_index(
        "ix_document_revision_document", table_name="document_revision"
    )
    op.drop_table("document_revision")
    op.drop_index("ix_document_project", table_name="document")
    op.drop_table("document")

    op.drop_column("message", "meta")
    op.drop_index("ix_colleague_participant", table_name="colleague")
    op.drop_constraint(
        "fk_colleague_participant", "colleague", type_="foreignkey"
    )
    op.drop_column("colleague", "participant_id")
