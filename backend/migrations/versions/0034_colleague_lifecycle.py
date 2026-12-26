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
    _reconcile_existing_data(op.get_bind())


def _reconcile_existing_data(connection):
    """Review #5: old pairs already present before 0034 must not stay split.

    Data written before this release may contain a colleague whose linked
    participant is archived while the colleague is still active/disabled, or
    API tokens issued to an archived participant (and its assignments). The
    archive side wins: the colleague is moved to ``archived`` and tokens /
    sessions of archived participants are revoked. The reconciliation only
    touches inconsistent rows, never removes them: colleague history,
    revisions, tasks and statistics stay untouched, so re-running the
    migration on a consistent database changes nothing.
    """

    inspector = sa.inspect(connection)
    tables = set(inspector.get_table_names())
    if not {"colleague", "participant"} <= tables:
        return
    connection.execute(
        sa.text(
            "UPDATE colleague c SET status = 'archived' "
            "FROM participant p "
            "WHERE c.participant_id = p.id "
            "AND p.archived_at IS NOT NULL "
            "AND c.status <> 'archived'"
        )
    )
    if "api_token" in tables and "assignment" in tables:
        connection.execute(
            sa.text(
                "UPDATE api_token SET revoked_at = now() "
                "WHERE revoked_at IS NULL AND ("
                " assignment_id IN ("
                "  SELECT a.id FROM assignment a "
                "  JOIN participant p ON p.id = a.participant_id "
                "  WHERE p.archived_at IS NOT NULL) "
                " OR participant_id IN ("
                "  SELECT p.id FROM participant p "
                "  WHERE p.archived_at IS NOT NULL))"
            )
        )
    if "session" in tables:
        connection.execute(
            sa.text(
                "UPDATE session s SET revoked_at = now() "
                "FROM participant p "
                "WHERE s.participant_id = p.id "
                "AND p.archived_at IS NOT NULL "
                "AND s.revoked_at IS NULL"
            )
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
