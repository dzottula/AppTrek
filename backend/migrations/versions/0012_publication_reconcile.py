"""Publication reconciliation (ТЗ-03 F): pending state and polling counters.

Revision ID: 0012_publication_reconcile
Revises: 0011_hardening_c
Create Date: 2026-12-13

A merge can now be *reported* before GitHub observes it in the base branch. Such
``publication`` rows are stored in ``state='pending'`` and the worker polls them
with the verified adapter; a human may still confirm manually. The polling
progress (attempts, last attempt time, last reason) is persisted so a stuck
publication becomes an explicit ``reconcile_failed`` instead of polling forever.

Existing rows were confirmed before this migration, so the new column defaults
to ``'confirmed'``; ``confirmed_at`` becomes nullable because a pending row has
not been confirmed yet.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0012_publication_reconcile"
down_revision: str | None = "0011_hardening_c"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "publication",
        sa.Column(
            "state",
            sa.String(length=16),
            server_default=sa.text("'confirmed'"),
            nullable=False,
        ),
    )
    op.add_column(
        "publication",
        sa.Column(
            "reconcile_attempts",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
    )
    op.add_column(
        "publication",
        sa.Column(
            "last_reconcile_at",
            sa.DateTime(timezone=True),
            nullable=True,
        ),
    )
    op.add_column(
        "publication",
        sa.Column("reconcile_error", sa.String(length=128), nullable=True),
    )
    op.alter_column(
        "publication",
        "confirmed_at",
        existing_type=sa.DateTime(timezone=True),
        nullable=True,
        # A confirmation time only exists for confirmed rows; the old
        # ``now()`` default would silently fill pending rows.
        server_default=None,
    )
    op.create_check_constraint(
        "ck_publication_state",
        "publication",
        "state IN ('pending', 'confirmed', 'reconcile_failed')",
    )
    op.create_index(
        "ix_publication_state_reconcile",
        "publication",
        ["state", "last_reconcile_at"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_publication_state_reconcile", table_name="publication"
    )
    op.drop_constraint(
        "ck_publication_state", "publication", type_="check"
    )
    # A pending row has no ``confirmed_at``; the prior schema required one.
    op.execute(
        "UPDATE publication SET confirmed_at = now() "
        "WHERE confirmed_at IS NULL"
    )
    op.alter_column(
        "publication",
        "confirmed_at",
        existing_type=sa.DateTime(timezone=True),
        nullable=False,
        server_default=sa.text("now()"),
    )
    op.drop_column("publication", "reconcile_error")
    op.drop_column("publication", "last_reconcile_at")
    op.drop_column("publication", "reconcile_attempts")
    op.drop_column("publication", "state")
