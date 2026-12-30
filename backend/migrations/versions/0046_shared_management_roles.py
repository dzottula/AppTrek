"""Allow a project participant to hold both management roles."""

import sqlalchemy as sa
from alembic import op

revision = "0046_shared_management_roles"
down_revision = "0045_assignment_work_start"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_constraint("ck_project_distinct_advisor", "project", type_="check")


def downgrade() -> None:
    op.execute("LOCK TABLE project IN ACCESS EXCLUSIVE MODE")
    if op.get_bind().scalar(sa.text("SELECT 1 FROM project WHERE advisor_id = lead_id LIMIT 1")):
        raise RuntimeError("Assign different participants to the management roles before downgrading.")
    op.create_check_constraint("ck_project_distinct_advisor", "project", "advisor_id <> lead_id")
