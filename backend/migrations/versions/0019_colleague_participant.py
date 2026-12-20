"""Colleague ↔ participant 1:1 uniqueness (CR-08).

Revision ID: 0019_colleague_participant
Revises: 0018_one_system_secretary
Create Date: 2026-12-16

The link between a colleague and its AI participant identity (ADR-050) must be
one-to-one: two colleagues must never share one participant, and the linked
participant must be of kind ``ai``. This migration creates a partial unique
index ``uq_colleague_participant`` on ``colleague(participant_id) WHERE
participant_id IS NOT NULL``.

Forward-only, no data changes: if the existing rows violate the invariant
(duplicate ``participant_id`` among colleagues, or a link to a participant with
``kind != 'ai'``), the migration fails with an explicit message and the operator
must resolve the conflict manually. Historical revisions are untouched and a
re-run of ``alembic upgrade head`` is a no-op.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019_colleague_participant"
down_revision: str | None = "0018_one_system_secretary"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INDEX_NAME = "uq_colleague_participant"


def upgrade() -> None:
    bind = op.get_bind()
    duplicates = bind.execute(
        sa.text(
            "SELECT participant_id, count(*) AS n, "
            "string_agg(id::text, ', ' ORDER BY id) AS colleagues "
            "FROM colleague WHERE participant_id IS NOT NULL "
            "GROUP BY participant_id HAVING count(*) > 1"
        )
    ).mappings().all()
    if duplicates:
        details = "; ".join(
            f"participant {row['participant_id']} used by {row['n']} "
            f"colleagues [{row['colleagues']}]"
            for row in duplicates
        )
        raise RuntimeError(
            "colleague contains rows sharing one participant_id "
            "(1:1 colleague/participant rule, CR-08); resolve the "
            f"duplicates before upgrading: {details}"
        )
    wrong_kind = bind.execute(
        sa.text(
            "SELECT c.id AS colleague_id, c.handle AS colleague_handle, "
            "p.id AS participant_id, p.kind AS participant_kind "
            "FROM colleague c JOIN participant p ON p.id = c.participant_id "
            "WHERE c.participant_id IS NOT NULL AND p.kind <> 'ai'"
        )
    ).mappings().all()
    if wrong_kind:
        details = "; ".join(
            f"colleague {row['colleague_id']} ({row['colleague_handle']}) "
            f"links participant {row['participant_id']} of kind "
            f"'{row['participant_kind']}'"
            for row in wrong_kind
        )
        raise RuntimeError(
            "colleague contains links to non-AI participants "
            "(1:1 colleague/participant rule, CR-08); resolve the "
            f"conflicts before upgrading: {details}"
        )
    op.create_index(
        INDEX_NAME,
        "colleague",
        ["participant_id"],
        unique=True,
        postgresql_where=sa.text("participant_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(INDEX_NAME, table_name="colleague")
