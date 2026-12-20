"""ТЗ-02.1 пакет C: надёжность worker/outbox/SSE.

Revision ID: 0011_hardening_c
Revises: 0010_hardening_b
Create Date: 2026-12-13

Adds an index on ``outbox_event (created_at, id)`` so the SSE grace window
(``created_at >= now - sse_grace_seconds``) can be answered without a full scan
when it is combined with the id cursor.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0011_hardening_c"
down_revision: str | None = "0010_hardening_b"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_outbox_event_created_at_id",
        "outbox_event",
        ["created_at", "id"],
    )


def downgrade() -> None:
    op.drop_index("ix_outbox_event_created_at_id", table_name="outbox_event")
