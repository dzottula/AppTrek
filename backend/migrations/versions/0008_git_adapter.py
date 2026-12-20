"""Verified GitHub adapter (ТЗ-03 stage 3).

Revision ID: 0008_git_adapter
Revises: 0007_colleague_runtime
Create Date: 2026-12-13

Adds the single per-project ``repository_binding`` (token stored as Fernet
ciphertext), the append-only ``git_fact`` journal and the ``publication`` record
that proves a merge was observed. ``git_fact`` reuses the
``apptrek_forbid_mutation`` trigger created in ``0003_domain``.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0008_git_adapter"
down_revision: str | None = "0007_colleague_runtime"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APPEND_ONLY_TABLES = ("git_fact",)


def upgrade() -> None:
    op.create_table(
        "repository_binding",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "project_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "provider",
            sa.String(length=32),
            server_default=sa.text("'github'"),
            nullable=False,
        ),
        sa.Column("owner", sa.String(length=255), nullable=False),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column(
            "base_branch",
            sa.String(length=255),
            server_default=sa.text("'main'"),
            nullable=False,
        ),
        sa.Column(
            "token_encrypted", sa.String(length=2048), nullable=True
        ),
        sa.Column(
            "api_base_url",
            sa.String(length=500),
            server_default=sa.text("'https://api.github.com'"),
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
            "provider IN ('github')", name="ck_repository_binding_provider"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "project_id", name="uq_repository_binding_project"
        ),
    )

    op.create_table(
        "git_fact",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "project_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("kind", sa.String(length=32), nullable=False),
        sa.Column("subject", sa.String(length=255), nullable=False),
        sa.Column(
            "payload",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        sa.Column(
            "fetched_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "ok",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.CheckConstraint(
            "kind IN ('commit', 'compare', 'checks', "
            "'branch_protection', 'pull_request')",
            name="ck_git_fact_kind",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_git_fact_project_fetched", "git_fact", ["project_id", "fetched_at"]
    )

    op.create_table(
        "publication",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "project_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "submission_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column("branch", sa.String(length=255), nullable=False),
        sa.Column("head_sha", sa.String(length=64), nullable=False),
        sa.Column("base_branch", sa.String(length=255), nullable=False),
        sa.Column("merged_sha", sa.String(length=64), nullable=False),
        sa.Column(
            "confirmed_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "confirmed_by", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "method",
            sa.String(length=32),
            server_default=sa.text("'github_confirmed'"),
            nullable=False,
        ),
        sa.Column(
            "checks_state",
            sa.String(length=16),
            server_default=sa.text("'unknown'"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "method IN ('github_confirmed', 'manual', 'manual_confirmation')",
            name="ck_publication_method",
        ),
        sa.CheckConstraint(
            "checks_state IN ('success', 'failure', 'pending', 'unknown')",
            name="ck_publication_checks_state",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["task_id"], ["task.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["submission_id"], ["submission.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["confirmed_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "task_id", "merged_sha", name="uq_publication_task_merged_sha"
        ),
    )
    op.create_index("ix_publication_project", "publication", ["project_id"])
    op.create_index("ix_publication_task", "publication", ["task_id"])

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

    op.drop_index("ix_publication_task", table_name="publication")
    op.drop_index("ix_publication_project", table_name="publication")
    op.drop_table("publication")
    op.drop_index("ix_git_fact_project_fetched", table_name="git_fact")
    op.drop_table("git_fact")
    op.drop_table("repository_binding")
