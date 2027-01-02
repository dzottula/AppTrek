"""KNOW-04 stage 1: the project knowledge assistant channel (Dasha).

Revision ID: 0052_know04_secretary_channel
Revises: 0051_mgt02_spec_workflow
Create Date: 2026-12-31

The project owner talks to the system secretary in one permanent per-project
channel. It is a new ``discussion.kind = 'secretary'`` row, isolated from the
ordinary, management and strategy histories: ``ck_discussion_kind`` is rebuilt
to allow the new kind (still only as a standalone discussion: ``task_id`` must
stay NULL), and a partial unique index keeps at most one secretary channel per
project. Renumbered after MGT-02 (0051_mgt02_spec_workflow) during integration.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0052_know04_secretary_channel"
down_revision: str | None = "0051_mgt02_spec_workflow"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("discussion")}
    if "uq_discussion_secretary_project" in indexes:
        return
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint(
        "ck_discussion_kind", "discussion",
        "kind IN ('ordinary', 'task_management') "
        "OR (task_id IS NULL AND kind IN ('management', 'strategy', 'secretary'))")
    op.create_index("uq_discussion_secretary_project", "discussion", ["project_id"],
                    unique=True, postgresql_where=sa.text("kind = 'secretary'"))


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM discussion WHERE kind = 'secretary' LIMIT 1")):
        raise RuntimeError("Cannot downgrade while secretary discussions exist")
    op.drop_index("uq_discussion_secretary_project", table_name="discussion")
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint(
        "ck_discussion_kind", "discussion",
        "kind IN ('ordinary', 'task_management') "
        "OR (task_id IS NULL AND kind IN ('management', 'strategy'))")
