"""Single system secretary: partial unique index on colleague.role.

Revision ID: 0018_one_system_secretary
Revises: 0017_draft_import
Create Date: 2026-12-14

The system secretary (Даша) is unique per installation (engineering journal,
§08.6 / ADR-050: the rule also covers a disabled colleague). The API rejects a
second ``system_secretary`` with 409 ``system_secretary_exists``; this partial
unique index is the race safety net for concurrent requests. Existing data is
untouched: the index is created only if no duplicates exist (none are possible
through the API before this change, but the guard keeps the migration safe).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018_one_system_secretary"
down_revision: str | None = "0017_draft_import"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INDEX_NAME = "uq_colleague_single_system_secretary"


def upgrade() -> None:
    duplicates = op.get_bind().execute(
        sa.text(
            "SELECT count(*) FROM colleague "
            "WHERE role = 'system_secretary' "
            "GROUP BY role HAVING count(*) > 1"
        )
    ).scalar()
    if duplicates:
        raise RuntimeError(
            "colleague contains more than one system_secretary row; "
            "resolve the duplicates before upgrading"
        )
    op.create_index(
        INDEX_NAME,
        "colleague",
        ["role"],
        unique=True,
        postgresql_where=sa.text("role = 'system_secretary'"),
    )


def downgrade() -> None:
    op.drop_index(INDEX_NAME, table_name="colleague")
