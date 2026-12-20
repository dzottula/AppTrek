"""Project domain: tasks, Kanban lifecycle, policies and append-only history.

Revision ID: 0003_domain
Revises: 0002_auth
Create Date: 2026-12-12

Append-only tables (``spec_revision``, ``submission``, ``review``,
``evidence``, ``task_event`` and ``project_policy``) are protected by a
PostgreSQL trigger that rejects UPDATE and DELETE for every row, regardless of
the code path. Triggers were chosen over ``REVOKE`` because the application
commonly connects as the table owner (where REVOKE UPDATE would be ineffective)
and because triggers raise an explicit, testable SQLSTATE (``23001``).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0003_domain"
down_revision: str | None = "0002_auth"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


APPEND_ONLY_TABLES = (
    "spec_revision",
    "submission",
    "review",
    "evidence",
    "task_event",
    "project_policy",
)


def upgrade() -> None:
    # --- Extend project -----------------------------------------------------
    op.add_column(
        "project",
        sa.Column(
            "owner_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.add_column(
        "project",
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'active'"),
            nullable=False,
        ),
    )
    op.add_column(
        "project",
        sa.Column(
            "version",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
    )
    op.create_foreign_key(
        "fk_project_owner_participant",
        "project",
        "participant",
        ["owner_participant_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.create_index("ix_project_owner", "project", ["owner_participant_id"])
    op.create_check_constraint(
        "ck_project_status",
        "project",
        "status IN ('active', 'archived')",
    )
    # The owner stays nullable at the database level for backwards
    # compatibility with legacy/seed rows; project creation through the service
    # always sets a human owner.

    # --- Repository metadata ------------------------------------------------
    op.create_table(
        "repository_metadata",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("provider", sa.String(length=64), nullable=False),
        sa.Column("url", sa.String(length=1024), nullable=False),
        sa.Column(
            "default_branch",
            sa.String(length=255),
            server_default=sa.text("'main'"),
            nullable=False,
        ),
        sa.Column(
            "is_primary",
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
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "uq_repository_primary_project",
        "repository_metadata",
        ["project_id"],
        unique=True,
        postgresql_where=sa.text("is_primary"),
    )

    # --- Project policy (immutable revisions) -------------------------------
    op.create_table(
        "project_policy",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column(
            "rules",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
        ),
        sa.Column(
            "merge_policy",
            sa.String(length=16),
            server_default=sa.text("'assisted'"),
            nullable=False,
        ),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "merge_policy IN ('manual', 'assisted', 'automatic')",
            name="ck_project_policy_merge_policy",
        ),
        sa.CheckConstraint(
            "version >= 1", name="ck_project_policy_version_positive"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "project_id", "version", name="uq_project_policy_project_version"
        ),
    )

    # --- Task ---------------------------------------------------------------
    op.create_table(
        "task",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=300), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column(
            "state",
            sa.String(length=16),
            server_default=sa.text("'idea'"),
            nullable=False,
        ),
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
            "assignee_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
        sa.Column(
            "version",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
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
        sa.Column("done_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "state IN ('idea', 'planned', 'in_progress', 'in_review', 'done')",
            name="ck_task_state",
        ),
        sa.CheckConstraint(
            "risk IN ('low', 'medium', 'high', 'critical')",
            name="ck_task_risk",
        ),
        sa.CheckConstraint(
            "autonomy IN ('a0', 'a1', 'a2', 'a3')",
            name="ck_task_autonomy",
        ),
        sa.CheckConstraint(
            "formality IN ('l0', 'l1', 'l2')",
            name="ck_task_formality",
        ),
        sa.CheckConstraint(
            "archived_at IS NOT NULL "
            "OR (state IN ('in_progress', 'in_review') "
            "AND assignee_participant_id IS NOT NULL) "
            "OR (state NOT IN ('in_progress', 'in_review'))",
            name="ck_task_active_assignee",
        ),
        sa.CheckConstraint("version >= 1", name="ck_task_version_positive"),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["assignee_participant_id"],
            ["participant.id"],
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "project_id", "number", name="uq_task_project_number"
        ),
    )
    op.create_index(
        "ix_task_project_state", "task", ["project_id", "state"]
    )

    # --- Spec revision ------------------------------------------------------
    op.create_table(
        "spec_revision",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "number >= 1", name="ck_spec_revision_number_positive"
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "task_id", "number", name="uq_spec_revision_task_number"
        ),
    )

    # --- Assignment ---------------------------------------------------------
    op.create_table(
        "assignment",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "participant_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "role",
            sa.String(length=32),
            server_default=sa.text("'assignee'"),
            nullable=False,
        ),
        sa.Column("assigned_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "assigned_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("released_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["participant_id"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["assigned_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "uq_assignment_active_task",
        "assignment",
        ["task_id"],
        unique=True,
        postgresql_where=sa.text("released_at IS NULL"),
    )

    # --- Run ----------------------------------------------------------------
    op.create_table(
        "run",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "assignment_id", postgresql.UUID(as_uuid=True), nullable=True
        ),
        sa.Column(
            "kind",
            sa.String(length=16),
            server_default=sa.text("'manual'"),
            nullable=False,
        ),
        sa.Column(
            "started_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("outcome", sa.String(length=32), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("external_ref", sa.String(length=512), nullable=True),
        sa.CheckConstraint(
            "kind IN ('manual', 'external')", name="ck_run_kind"
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["assignment_id"], ["assignment.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
    )

    # --- Submission ---------------------------------------------------------
    op.create_table(
        "submission",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("run_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "spec_revision_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("summary", sa.Text(), nullable=False),
        sa.Column(
            "payload",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["run_id"], ["run.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["spec_revision_id"], ["spec_revision.id"], ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
    )

    # --- Review -------------------------------------------------------------
    op.create_table(
        "review",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "submission_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column(
            "reviewer_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column("verdict", sa.String(length=16), nullable=False),
        sa.Column("comment", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "verdict IN ('approve', 'request_changes', 'reject')",
            name="ck_review_verdict",
        ),
        sa.ForeignKeyConstraint(
            ["submission_id"], ["submission.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["reviewer_participant_id"],
            ["participant.id"],
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id"),
    )

    # --- Approval -----------------------------------------------------------
    op.create_table(
        "approval",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column(
            "approver_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column("decision", sa.String(length=16), nullable=False),
        sa.Column("comment", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("invalidated_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "kind IN ('risk', 'review', 'merge')", name="ck_approval_kind"
        ),
        sa.CheckConstraint(
            "decision IN ('approve', 'reject')",
            name="ck_approval_decision",
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["approver_participant_id"],
            ["participant.id"],
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_approval_task_kind", "approval", ["task_id", "kind"]
    )

    # --- Evidence -----------------------------------------------------------
    op.create_table(
        "evidence",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("kind", sa.String(length=64), nullable=False),
        sa.Column("uri_or_text", sa.Text(), nullable=False),
        sa.Column("hash", sa.String(length=128), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
    )

    # --- Task event (append-only journal) -----------------------------------
    op.create_table(
        "task_event",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("from_state", sa.String(length=16), nullable=True),
        sa.Column("to_state", sa.String(length=16), nullable=False),
        sa.Column("command", sa.String(length=32), nullable=False),
        sa.Column(
            "actor_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column(
            "at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("reason", sa.String(length=255), nullable=True),
        sa.Column("version_before", sa.Integer(), nullable=False),
        sa.Column("version_after", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["actor_participant_id"],
            ["participant.id"],
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_task_event_task_at", "task_event", ["task_id", "at"]
    )

    # --- Append-only protection --------------------------------------------
    op.execute(
        """
        CREATE OR REPLACE FUNCTION apptrek_forbid_mutation() RETURNS trigger AS $$
        BEGIN
            RAISE EXCEPTION
                'append-only table %: % is not allowed',
                TG_TABLE_NAME, TG_OP
                USING ERRCODE = 'restrict_violation';
        END;
        $$ LANGUAGE plpgsql;
        """
    )
    for table in APPEND_ONLY_TABLES:
        op.execute(
            f"CREATE TRIGGER trg_{table}_append_only "
            f"BEFORE UPDATE OR DELETE ON {table} "
            f"FOR EACH ROW EXECUTE FUNCTION apptrek_forbid_mutation();"
        )


def downgrade() -> None:
    for table in APPEND_ONLY_TABLES:
        op.execute(f"DROP TRIGGER IF EXISTS trg_{table}_append_only ON {table};")
    op.execute("DROP FUNCTION IF EXISTS apptrek_forbid_mutation();")

    op.drop_index("ix_task_event_task_at", table_name="task_event")
    op.drop_table("task_event")
    op.drop_table("evidence")
    op.drop_index("ix_approval_task_kind", table_name="approval")
    op.drop_table("approval")
    op.drop_table("review")
    op.drop_table("submission")
    op.drop_table("run")
    op.drop_index("uq_assignment_active_task", table_name="assignment")
    op.drop_table("assignment")
    op.drop_table("spec_revision")
    op.drop_index("ix_task_project_state", table_name="task")
    op.drop_table("task")
    op.drop_table("project_policy")
    op.drop_index(
        "uq_repository_primary_project", table_name="repository_metadata"
    )
    op.drop_table("repository_metadata")

    op.drop_constraint("ck_project_status", "project", type_="check")
    op.drop_index("ix_project_owner", table_name="project")
    op.drop_constraint(
        "fk_project_owner_participant", "project", type_="foreignkey"
    )
    op.drop_column("project", "version")
    op.drop_column("project", "status")
    op.drop_column("project", "owner_participant_id")
