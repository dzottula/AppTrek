"""Project strategy channel: a second private discussion per project.

Revision ID: 0043_strategy_chat
Revises: 0042_colleague_system_secretary
Create Date: 2026-12-29

The strategy tab keeps a persistent discussion between the project owner,
the project manager (lead) and the technical advisor. It is a separate
``discussion.kind = 'strategy'`` row, isolated from the management (plan)
channel: histories are never mixed and each project has at most one strategy
channel. Colleague runs addressed to the advisor carry ``strategy_target`` and
the ``advisor_version`` they were scheduled under; the lead case reuses the
existing ``lead_version`` column.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0043_strategy_chat"
down_revision: str | None = "0042_colleague_system_secretary"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    columns = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("colleague_run")}
    if "strategy_target" in columns:
        return
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint(
        "ck_discussion_kind", "discussion",
        "kind = 'ordinary' OR (task_id IS NULL AND kind IN ('management', 'strategy'))")
    op.create_index("uq_discussion_strategy_project", "discussion", ["project_id"],
                    unique=True, postgresql_where=sa.text("kind = 'strategy'"))
    op.add_column("colleague_run", sa.Column("strategy_target", sa.String(16)))
    op.add_column("colleague_run", sa.Column("advisor_version", sa.Integer()))
    op.create_check_constraint(
        "ck_colleague_run_strategy_target", "colleague_run",
        "strategy_target IS NULL OR strategy_target IN ('lead', 'advisor')")
    op.create_index("ix_colleague_run_discussion", "colleague_run", ["discussion_id"])


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM discussion WHERE kind = 'strategy' LIMIT 1")):
        raise RuntimeError("Cannot downgrade while strategy discussions exist")
    op.drop_index("ix_colleague_run_discussion", table_name="colleague_run")
    op.drop_constraint("ck_colleague_run_strategy_target", "colleague_run", type_="check")
    op.drop_column("colleague_run", "advisor_version")
    op.drop_column("colleague_run", "strategy_target")
    op.drop_index("uq_discussion_strategy_project", table_name="discussion")
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint(
        "ck_discussion_kind", "discussion",
        "kind = 'ordinary' OR (kind = 'management' AND task_id IS NULL)")
