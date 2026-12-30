"""Idea decision history: append-only consideration outcomes.

Revision ID: 0047_idea_decisions
Revises: 0046_ideas
Create Date: 2026-12-30

Adds ``idea_decision``: every recorded outcome of an idea (including an
explicit return to discussion) is stored as a separate row, so a previous
decision keeps its status, reason, linked task, author and timestamp after the
idea is reopened and decided again. The revision is additive; downgrade
refuses to drop a populated history table.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0047_idea_decisions"
down_revision: str | None = "0046_ideas"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "idea_decision",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "idea_id",
            UUID(as_uuid=True),
            sa.ForeignKey("idea.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column(
            "linked_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "decided_by",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "status IN ('matured', 'accepted', 'deferred', 'rejected', 'discussing')",
            name="ck_idea_decision_status",
        ),
    )
    op.create_index("ix_idea_decision_idea", "idea_decision", ["idea_id", "decided_at"])


def downgrade() -> None:
    op.execute("LOCK TABLE idea_decision IN ACCESS EXCLUSIVE MODE")
    populated = op.get_bind().scalar(sa.text(
        "SELECT EXISTS (SELECT 1 FROM idea_decision)"
    ))
    if populated:
        raise RuntimeError("Restore a verified backup to roll back idea decision history.")
    op.drop_index("ix_idea_decision_idea", table_name="idea_decision")
    op.drop_table("idea_decision")
