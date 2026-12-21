"""Colleague kind: internal (AppTrek-managed) and external (external harness).

Existing colleagues become ``internal`` — data-level backward compatibility.
External colleagues have no binding to an AppTrek model provider, so
``colleague_revision.persona_text`` and ``model_config_id`` become nullable.
Idempotent like 0026: every step checks the live schema first.
"""
from alembic import op
import sqlalchemy as sa

revision = "0027_colleague_kind"
down_revision = "0026_diagnostics"


def _columns(inspector, table):
    return {column["name"] for column in inspector.get_columns(table)}


def _check_exists(inspector, table, name):
    return any(
        constraint.get("name") == name
        for constraint in inspector.get_check_constraints(table)
    )


def upgrade():
    inspector = sa.inspect(op.get_bind())
    columns = _columns(inspector, "colleague")
    if "kind" not in columns:
        op.add_column(
            "colleague",
            sa.Column(
                "kind", sa.String(16), nullable=False, server_default="internal"
            ),
        )
    if not _check_exists(inspector, "colleague", "ck_colleague_kind"):
        op.create_check_constraint(
            "ck_colleague_kind",
            "colleague",
            "kind IN ('internal', 'external')",
        )

    revision_columns = _columns(inspector, "colleague_revision")
    if "persona_text" in revision_columns:
        # An external colleague carries no AppTrek persona/model binding.
        op.alter_column("colleague_revision", "persona_text", nullable=True)
    if "model_config_id" in revision_columns:
        op.alter_column("colleague_revision", "model_config_id", nullable=True)


def downgrade():
    # Keep the additive column. Refuse a schema that cannot represent the data.
    connection = op.get_bind()
    if connection.scalar(sa.text(
        "SELECT EXISTS(SELECT 1 FROM colleague WHERE kind='external') OR "
        "EXISTS(SELECT 1 FROM colleague_revision WHERE persona_text IS NULL OR model_config_id IS NULL)"
    )):
        raise RuntimeError("External colleagues or revisions require ADR-057")
    op.alter_column("colleague_revision", "persona_text", nullable=False)
    op.alter_column("colleague_revision", "model_config_id", nullable=False)
