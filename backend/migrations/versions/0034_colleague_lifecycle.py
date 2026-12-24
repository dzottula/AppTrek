"""Colleague lifecycle: archived state and external info fields (DOG-01).

``colleague.status`` gains a third state ``archived`` (history kept: identity,
revisions, tasks and statistics stay untouched). Archiving syncs the linked AI
participant (``participant.archived_at``), so both entities never contradict.

An external colleague is described with informational fields
``external_model`` and ``external_harness``: they are not an AppTrek model
provider binding and grant no rights.

Idempotent like 0027: every step checks the live schema first.
"""
from alembic import op
import sqlalchemy as sa

revision = "0034_colleague_lifecycle"
down_revision = "0033_document_proposals"


def _columns(inspector, table):
    return {column["name"] for column in inspector.get_columns(table)}


def _check_constraint(inspector, table, name):
    for constraint in inspector.get_check_constraints(table):
        if constraint.get("name") == name:
            return constraint.get("sqltext") or ""
    return None


def upgrade():
    inspector = sa.inspect(op.get_bind())
    columns = _columns(inspector, "colleague")
    if "external_model" not in columns:
        op.add_column(
            "colleague",
            sa.Column("external_model", sa.String(200), nullable=True),
        )
    if "external_harness" not in columns:
        op.add_column(
            "colleague",
            sa.Column("external_harness", sa.String(200), nullable=True),
        )
    current = _check_constraint(inspector, "colleague", "ck_colleague_status")
    if current is not None and "archived" not in current:
        op.drop_constraint("ck_colleague_status", "colleague", type_="check")
    if current is None or "archived" not in current:
        op.create_check_constraint(
            "ck_colleague_status",
            "colleague",
            "status IN ('active', 'disabled', 'archived')",
        )


def downgrade():
    # Keep the additive columns (0027 style): an external card's informational
    # fields are harmless for older code. An archived colleague cannot exist
    # under the old constraint, so map it to disabled explicitly.
    connection = op.get_bind()
    connection.execute(
        sa.text("UPDATE colleague SET status = 'disabled' WHERE status = 'archived'")
    )
    inspector = sa.inspect(connection)
    current = _check_constraint(inspector, "colleague", "ck_colleague_status")
    if current is not None and "archived" in current:
        op.drop_constraint("ck_colleague_status", "colleague", type_="check")
        op.create_check_constraint(
            "ck_colleague_status",
            "colleague",
            "status IN ('active', 'disabled')",
        )
