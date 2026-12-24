"""Allow an account to exist before any project assignment."""
from alembic import op
import sqlalchemy as sa

revision = "0030_provider_account"
down_revision = "0029_model_limits"


def upgrade():
    for field in ("project_id", "colleague_id"):
        op.alter_column("chat_plan", field, nullable=True)
    name = "ck_chat_plan_assignment_pair"
    if not any(c["name"] == name for c in sa.inspect(op.get_bind()).get_check_constraints("chat_plan")):
        op.create_check_constraint(name, "chat_plan", "(project_id IS NULL) = (colleague_id IS NULL)")


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM chat_plan WHERE project_id IS NULL)")):
        raise RuntimeError("Unassigned accounts must be retained")
    op.drop_constraint("ck_chat_plan_assignment_pair", "chat_plan", type_="check")
    for field in ("project_id", "colleague_id"):
        op.alter_column("chat_plan", field, nullable=False)
