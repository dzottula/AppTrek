"""Drop the global colleague working role, keep the system secretary seat.

Revision ID: 0042_colleague_system_secretary
Revises: 0041_management_task_batch
Create Date: 2026-12-28

The global working role (``system_secretary`` / ``developer`` / ``reviewer``)
is removed from the data model. Only the system status of the single secretary
seat (Даша) is kept, represented explicitly by the boolean flag
``colleague.is_system_secretary``. Project-level roles live in membership,
project functions and task assignments and are not touched: no assignments,
memberships or history rows are changed.

Like the additive migrations, the downgrade keeps the new column so an older
schema with current ORM code still works; it restores the old ``role`` column
from the flag and the old partial unique index.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0042_colleague_system_secretary"
down_revision: str | None = "0041_management_task_batch"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INDEX_NAME = "uq_colleague_single_system_secretary"


def _columns() -> set[str]:
    return {
        column["name"]
        for column in sa.inspect(op.get_bind()).get_columns("colleague")
    }


def _indexes() -> set[str]:
    return {
        index["name"]
        for index in sa.inspect(op.get_bind()).get_indexes("colleague")
    }


def _checks() -> set[str]:
    return {
        constraint["name"]
        for constraint in sa.inspect(op.get_bind()).get_check_constraints("colleague")
        if constraint.get("name")
    }


def upgrade() -> None:
    columns = _columns()
    if "is_system_secretary" not in columns:
        op.add_column(
            "colleague",
            sa.Column(
                "is_system_secretary",
                sa.Boolean(),
                nullable=False,
                server_default=sa.text("false"),
            ),
        )
    # Existing data is preserved: the current system secretary keeps its seat.
    if "role" in columns:
        op.execute(
            "UPDATE colleague SET is_system_secretary = (role = 'system_secretary')"
        )
    if INDEX_NAME in _indexes():
        op.drop_index(INDEX_NAME, table_name="colleague")
    if "ck_colleague_role" in _checks():
        op.drop_constraint("ck_colleague_role", "colleague", type_="check")
    for name in ("prior_role", "role"):
        if name in _columns():
            op.drop_column("colleague", name)
    op.create_index(
        INDEX_NAME,
        "colleague",
        ["is_system_secretary"],
        unique=True,
        postgresql_where=sa.text("is_system_secretary"),
    )


def downgrade() -> None:
    if INDEX_NAME in _indexes():
        op.drop_index(INDEX_NAME, table_name="colleague")
    if "role" not in _columns():
        op.add_column("colleague", sa.Column("role", sa.String(32), nullable=True))
    op.execute(
        "UPDATE colleague SET role = CASE WHEN is_system_secretary "
        "THEN 'system_secretary' ELSE 'developer' END"
    )
    op.alter_column("colleague", "role", nullable=False)
    if "prior_role" not in _columns():
        op.add_column("colleague", sa.Column("prior_role", sa.String(32)))
    if "ck_colleague_role" not in _checks():
        op.create_check_constraint(
            "ck_colleague_role",
            "colleague",
            "role IN ('system_secretary', 'developer', 'reviewer')",
        )
    op.create_index(
        INDEX_NAME,
        "colleague",
        ["role"],
        unique=True,
        postgresql_where=sa.text("role = 'system_secretary'"),
    )
