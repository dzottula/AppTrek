"""Project specialties and versioned task staffing snapshots."""
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB
from alembic import op

revision = "0024_team"
down_revision = "0023_project_lead"


COLUMNS = {
    "membership": ("functions",),
    "task": ("team", "complexity", "priority", "acceptance_criteria", "team_revision"),
    "submission": ("team_revision",),
}


def upgrade():
    inspector = sa.inspect(op.get_bind())
    if any(c["name"] == "_retained_functions" for c in inspector.get_columns("membership")):
        for table, names in COLUMNS.items():
            for name in names:
                op.alter_column(table, "_retained_" + name, new_column_name=name)
        return
    op.add_column("membership", sa.Column("functions", JSONB, nullable=False, server_default="[]"))
    op.add_column("task", sa.Column("team", JSONB))
    op.add_column("task", sa.Column("complexity", sa.Integer, nullable=False, server_default="1"))
    op.add_column("task", sa.Column("priority", sa.String(12), nullable=False, server_default="normal"))
    op.add_column("task", sa.Column("acceptance_criteria", sa.Text))
    for table in ("task", "submission"):
        op.add_column(table, sa.Column("team_revision", sa.Integer, nullable=False, server_default="0"))
    op.create_check_constraint("ck_task_complexity", "task", "complexity BETWEEN 1 AND 3")
    op.create_check_constraint("ck_task_priority", "task", "priority IN ('low','normal','high','blocker')")


def downgrade():
    bind = op.get_bind()
    bind.execute(sa.text("LOCK TABLE membership, task, submission IN ACCESS EXCLUSIVE MODE"))
    if bind.scalar(sa.text(
        "SELECT EXISTS (SELECT 1 FROM membership WHERE functions <> '[]'::jsonb) "
        "OR EXISTS (SELECT 1 FROM task WHERE team IS NOT NULL AND team <> 'null'::jsonb "
        "OR complexity <> 1 OR priority <> 'normal' OR acceptance_criteria IS NOT NULL "
        "OR team_revision <> 0) OR EXISTS (SELECT 1 FROM submission WHERE team_revision <> 0)"
    )):
        raise RuntimeError("Task staffing data requires forward migration")
    for table, names in COLUMNS.items():
        for name in names:
            op.alter_column(table, name, new_column_name="_retained_" + name)
