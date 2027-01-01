"""KNOW-04.2: per-run usage link and the secretary stop switch.

Revision ID: 0054_know04_run_stop_usage
Revises: 0053_know04_knowledge_proposals
Create Date: 2027-01-01

``model_run.chat_run_id`` ties every gateway call of one secretary (or other
chat) turn to its ``colleague_run``, so the channel can aggregate calls,
tokens, cost and errors per turn instead of reading the single
``management_run_id`` link used by management/strategy turns. The column is a
plain indexed UUID WITHOUT a foreign key: every chat-turn ``model_run`` row is
written mid-turn through the gateway's short-lived journal session, while the
worker keeps the ``colleague_run`` row locked FOR UPDATE for the whole turn —
an FK insert would take FOR KEY SHARE on that row and block until the turn
ends (the same hazard that keeps ``colleague_run_stop`` FK-less; a DEFERRABLE
constraint would only move the block to the journal COMMIT).

``colleague_run_stop`` is the per-run stop switch consulted by the runtime
between model steps and before every tool dispatch. It deliberately has no
foreign key to ``colleague_run`` for the same reason: the switch must stay
committable while the turn is in flight.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0054_know04_run_stop_usage"
down_revision: str | None = "0053_know04_knowledge_proposals"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("model_run")}
    if "chat_run_id" not in columns:
        # Plain indexed UUID, no FK: see the docstring for the mid-turn
        # journal-session KEY SHARE hazard.
        op.add_column("model_run", sa.Column("chat_run_id", sa.UUID(as_uuid=True), nullable=True))
    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("model_run")}
    if "ix_model_run_chat_run" not in indexes:
        op.create_index("ix_model_run_chat_run", "model_run", ["chat_run_id"])
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "colleague_run_stop" not in tables:
        op.create_table(
            "colleague_run_stop",
            sa.Column("run_id", sa.UUID(as_uuid=True), primary_key=True),
            sa.Column("project_id", sa.UUID(as_uuid=True), nullable=False),
            sa.Column("requested_at", sa.DateTime(timezone=True), nullable=False,
                      server_default=sa.text("now()")),
            sa.Column("requested_by", sa.UUID(as_uuid=True), nullable=True),
        )


def downgrade() -> None:
    op.drop_table("colleague_run_stop")
    op.drop_index("ix_model_run_chat_run", table_name="model_run")
    op.drop_column("model_run", "chat_run_id")
