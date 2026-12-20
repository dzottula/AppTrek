"""Server-resolved Git base on issuance and on the immutable submission."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0022_token_source"
down_revision = "0021_token_documents"
branch_labels = None
depends_on = None

TABLES = ("api_token", "submission")


def upgrade() -> None:
    for table in TABLES:
        if any(c["name"] == "_retained_repository_snapshot"
               for c in sa.inspect(op.get_bind()).get_columns(table)):
            op.alter_column(table, "_retained_repository_snapshot",
                            new_column_name="repository_snapshot")
        else:
            op.add_column(table, sa.Column("repository_snapshot", JSONB(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    bind.execute(sa.text("LOCK TABLE api_token, submission IN ACCESS EXCLUSIVE MODE"))
    if bind.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM api_token) OR EXISTS (SELECT 1 FROM submission)")):
        raise RuntimeError("downgrade requires empty token and submission tables")
    for table in TABLES:
        op.alter_column(table, "repository_snapshot", new_column_name="_retained_repository_snapshot")
