"""Record explicit external executor work start.

Revision ID: 0045_assignment_work_start
Revises: 0044_task_structure
"""

import sqlalchemy as sa
from alembic import op

revision = "0045_assignment_work_start"
down_revision = "0044_task_structure"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("assignment", sa.Column("work_started_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.execute("LOCK TABLE assignment IN ACCESS EXCLUSIVE MODE")
    if op.get_bind().scalar(sa.text("SELECT 1 FROM assignment WHERE work_started_at IS NOT NULL LIMIT 1")):
        raise RuntimeError("Restore a verified backup to roll back active work start records.")
    op.drop_column("assignment", "work_started_at")
