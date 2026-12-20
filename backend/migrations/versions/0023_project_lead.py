"""Keep the human issuer and the permanent AI actor distinct."""
import sqlalchemy as sa
from alembic import op

revision = "0023_project_lead"
down_revision = "0022_token_source"
branch_labels = None
depends_on = None


def upgrade():
    if any(c["name"] == "_retained_lead_id" for c in sa.inspect(op.get_bind()).get_columns("api_token")):
        op.alter_column("api_token", "_retained_lead_id", new_column_name="lead_participant_id")
    else:
        op.add_column("api_token", sa.Column("lead_participant_id", sa.Uuid(),
                                            sa.ForeignKey("participant.id"), nullable=True))


def downgrade():
    bind = op.get_bind()
    bind.execute(sa.text("LOCK TABLE api_token IN ACCESS EXCLUSIVE MODE"))
    if bind.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM api_token WHERE lead_participant_id IS NOT NULL)")):
        raise RuntimeError("lead grants require forward migration")
    op.alter_column("api_token", "lead_participant_id", new_column_name="_retained_lead_id")
