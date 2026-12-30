"""Project ideas: idea and idea_message tables.

Revision ID: 0046_ideas
Revises: 0045_assignment_work_start
Create Date: 2026-12-30

Adds the project-scoped ``idea`` entity of the agreed Ideas concept and its
discussion messages. An idea is independent of ``task``: the only relationship
is the optional ``linked_task_id`` recorded by an explicit decision. The
revision is additive; downgrade refuses to drop populated tables.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0046_ideas"
down_revision: str | None = "0045_assignment_work_start"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "idea",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "project_id",
            UUID(as_uuid=True),
            sa.ForeignKey("project.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(300), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("category", sa.String(64), nullable=True),
        sa.Column(
            "status",
            sa.String(16),
            nullable=False,
            server_default=sa.text("'new'"),
        ),
        sa.Column(
            "author_id",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "linked_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("decision_note", sa.Text(), nullable=True),
        sa.Column(
            "decided_by",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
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
        sa.Column(
            "version",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
        sa.CheckConstraint(
            "status IN ('new', 'discussing', 'matured', 'accepted', "
            "'deferred', 'rejected')",
            name="ck_idea_status",
        ),
        sa.CheckConstraint("version >= 1", name="ck_idea_version_positive"),
        sa.UniqueConstraint("project_id", "number", name="uq_idea_project_number"),
    )
    op.create_index("ix_idea_project_status", "idea", ["project_id", "status"])

    op.create_table(
        "idea_message",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "idea_id",
            UUID(as_uuid=True),
            sa.ForeignKey("idea.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "author_id",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_index("ix_idea_message_idea", "idea_message", ["idea_id", "created_at"])


def downgrade() -> None:
    op.execute("LOCK TABLE idea, idea_message IN ACCESS EXCLUSIVE MODE")
    populated = op.get_bind().scalar(sa.text(
        "SELECT EXISTS (SELECT 1 FROM idea) OR EXISTS (SELECT 1 FROM idea_message)"
    ))
    if populated:
        raise RuntimeError("Restore a verified backup to roll back project ideas.")
    op.drop_index("ix_idea_message_idea", table_name="idea_message")
    op.drop_table("idea_message")
    op.drop_index("ix_idea_project_status", table_name="idea")
    op.drop_table("idea")
