"""Collaboration: discussions, messages, proposals, decisions, votes and stop.

Revision ID: 0004_collab
Revises: 0003_domain
Create Date: 2026-12-12

Append-only tables (``message_revision`` and ``decision``) reuse the
``apptrek_forbid_mutation`` trigger created in ``0003_domain``. It rejects
UPDATE and DELETE for every row with SQLSTATE ``23001``.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0004_collab"
down_revision: str | None = "0003_domain"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


APPEND_ONLY_TABLES = (
    "message_revision",
    "decision",
)


def upgrade() -> None:
    # --- Stop switches on existing entities ---------------------------------
    op.add_column(
        "project",
        sa.Column(
            "stopped",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
    )
    op.add_column(
        "project",
        sa.Column("stopped_reason", sa.Text(), nullable=True),
    )
    op.add_column(
        "participant",
        sa.Column(
            "stopped",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
    )
    op.add_column(
        "participant",
        sa.Column("stopped_reason", sa.Text(), nullable=True),
    )

    # --- Discussion ---------------------------------------------------------
    op.create_table(
        "discussion",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("title", sa.String(length=300), nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "version",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "version >= 1", name="ck_discussion_version_positive"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["project.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["task_id"], ["task.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_discussion_project", "discussion", ["project_id"])
    op.create_index("ix_discussion_task", "discussion", ["task_id"])

    # --- Message ------------------------------------------------------------
    op.create_table(
        "message",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("discussion_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column(
            "author_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "current_revision_number",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.CheckConstraint("number >= 1", name="ck_message_number_positive"),
        sa.CheckConstraint(
            "current_revision_number >= 1",
            name="ck_message_current_revision_positive",
        ),
        sa.ForeignKeyConstraint(
            ["discussion_id"], ["discussion.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["author_participant_id"],
            ["participant.id"],
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "discussion_id", "number", name="uq_message_discussion_number"
        ),
    )
    op.create_index("ix_message_discussion", "message", ["discussion_id"])

    # --- Message revision (append-only) ------------------------------------
    op.create_table(
        "message_revision",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("message_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("edited_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "number >= 1", name="ck_message_revision_number_positive"
        ),
        sa.ForeignKeyConstraint(
            ["message_id"], ["message.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["edited_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "message_id", "number", name="uq_message_revision_number"
        ),
    )

    # --- Proposal -----------------------------------------------------------
    op.create_table(
        "proposal",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("discussion_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("message_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("title", sa.String(length=300), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'open'"),
            nullable=False,
        ),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('open', 'accepted', 'rejected')",
            name="ck_proposal_status",
        ),
        sa.ForeignKeyConstraint(
            ["discussion_id"], ["discussion.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["message_id"], ["message.id"], ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_proposal_discussion", "proposal", ["discussion_id"])

    # --- Decision (append-only, one active per proposal) -------------------
    op.create_table(
        "decision",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("proposal_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("decision", sa.String(length=16), nullable=False),
        sa.Column("rationale", sa.Text(), nullable=False),
        sa.Column("decided_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "decision IN ('accept', 'reject')", name="ck_decision_kind"
        ),
        sa.ForeignKeyConstraint(
            ["proposal_id"], ["proposal.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["decided_by"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("proposal_id", name="uq_decision_proposal"),
    )

    # --- Task vote (Pulse: one vote per human) -----------------------------
    op.create_table(
        "task_vote",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("task_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("participant_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "weight",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "weight >= 1", name="ck_task_vote_weight_positive"
        ),
        sa.ForeignKeyConstraint(["task_id"], ["task.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["participant_id"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "task_id", "participant_id", name="uq_task_vote_task_participant"
        ),
    )
    op.create_index("ix_task_vote_task", "task_vote", ["task_id"])

    # --- Instance settings singleton ---------------------------------------
    op.create_table(
        "instance_settings",
        sa.Column(
            "id",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.Column(
            "stopped_all",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("stopped_reason", sa.Text(), nullable=True),
        sa.Column("updated_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("id = 1", name="ck_instance_settings_singleton"),
        sa.ForeignKeyConstraint(
            ["updated_by"], ["participant.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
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

    op.drop_table("instance_settings")
    op.drop_index("ix_task_vote_task", table_name="task_vote")
    op.drop_table("task_vote")
    op.drop_table("decision")
    op.drop_index("ix_proposal_discussion", table_name="proposal")
    op.drop_table("proposal")
    op.drop_table("message_revision")
    op.drop_index("ix_message_discussion", table_name="message")
    op.drop_table("message")
    op.drop_index("ix_discussion_task", table_name="discussion")
    op.drop_index("ix_discussion_project", table_name="discussion")
    op.drop_table("discussion")

    op.drop_column("participant", "stopped_reason")
    op.drop_column("participant", "stopped")
    op.drop_column("project", "stopped_reason")
    op.drop_column("project", "stopped")
