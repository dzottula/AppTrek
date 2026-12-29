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
    raise RuntimeError("Restore a verified backup to roll back the work start records.")
