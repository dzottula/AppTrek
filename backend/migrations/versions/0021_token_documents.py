"""Default-deny document grants for external assignments."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY, UUID

revision = "0021_token_documents"
down_revision = "0020_claim_spec"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A rehearsal on an empty database may have retained this column.
    if sa.inspect(op.get_bind()).has_table("api_token") and any(
        column["name"] == "_retained_document_revision_ids"
        for column in sa.inspect(op.get_bind()).get_columns("api_token")
    ):
        op.alter_column("api_token", "_retained_document_revision_ids", new_column_name="document_revision_ids")
        return
    op.add_column(
        "api_token",
        sa.Column("document_revision_ids", ARRAY(UUID(as_uuid=True)),
                  nullable=False, server_default=sa.text("'{}'::uuid[]")),
    )


def downgrade() -> None:
    # Never allow old code to reinterpret live access grants. No DROP or data loss.
    bind = op.get_bind()
    bind.execute(sa.text("LOCK TABLE api_token IN ACCESS EXCLUSIVE MODE"))
    if bind.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM api_token)")):
        raise RuntimeError("downgrade requires an empty api_token table")
    op.alter_column("api_token", "document_revision_ids", new_column_name="_retained_document_revision_ids")
