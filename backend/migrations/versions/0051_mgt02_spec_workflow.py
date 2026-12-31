"""Task specification workflow and management proposals.

Revision ID: 0051_mgt02_spec_workflow
Revises: 0050_document_row_version
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0051_mgt02_spec_workflow"
down_revision = "0050_document_row_version"
branch_labels = None
depends_on = None

PROJECT_CHANNELS = "kind = 'ordinary' OR (task_id IS NULL AND kind IN ('management', 'strategy'))"
CHANNELS = "kind IN ('ordinary', 'task_management') OR (task_id IS NULL AND kind IN ('management', 'strategy'))"


def upgrade():
    op.add_column("task", sa.Column("spec_state", sa.String(16)))
    op.create_check_constraint(
        "ck_task_spec_state", "task",
        "spec_state IS NULL OR spec_state IN ('empty','draft','discussing','returned','approved')",
    )
    for column, constraint in (
        ("working_spec_revision_id", "fk_task_working_spec"),
        ("approved_spec_revision_id", "fk_task_approved_spec"),
    ):
        op.add_column("task", sa.Column(column, postgresql.UUID(as_uuid=True)))
        op.create_foreign_key(constraint, "task", "spec_revision", [column], ["id"])
    op.add_column("task", sa.Column("management_origin", postgresql.JSONB()))
    op.add_column("spec_revision", sa.Column("management_origin", postgresql.JSONB()))
    op.add_column("task_event", sa.Column("spec_revision_id", postgresql.UUID(as_uuid=True)))
    op.create_foreign_key(
        "fk_task_event_spec", "task_event", "spec_revision", ["spec_revision_id"], ["id"],
        ondelete="SET NULL",
    )
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint("ck_discussion_kind", "discussion", CHANNELS)
    op.create_index(
        "uq_discussion_task_management", "discussion", ["task_id"], unique=True,
        postgresql_where=sa.text("kind = 'task_management'"),
    )
    op.add_column("proposal", sa.Column("management_action", postgresql.JSONB()))
    op.add_column("proposal", sa.Column("management_result", postgresql.JSONB()))


def downgrade():
    if op.get_bind().scalar(sa.text("""
        SELECT EXISTS (SELECT 1 FROM discussion WHERE kind = 'task_management')
            OR EXISTS (SELECT 1 FROM proposal WHERE management_action IS NOT NULL)
            OR EXISTS (SELECT 1 FROM task WHERE spec_state IS NOT NULL)
    """)):
        raise RuntimeError("Cannot downgrade while managed tasks or conversations exist")
    op.drop_column("proposal", "management_result")
    op.drop_column("proposal", "management_action")
    op.drop_index("uq_discussion_task_management", table_name="discussion")
    op.drop_constraint("ck_discussion_kind", "discussion", type_="check")
    op.create_check_constraint("ck_discussion_kind", "discussion", PROJECT_CHANNELS)
    op.drop_constraint("fk_task_event_spec", "task_event", type_="foreignkey")
    op.drop_column("task_event", "spec_revision_id")
    op.drop_column("spec_revision", "management_origin")
    op.drop_column("task", "management_origin")
    for column, constraint in (
        ("approved_spec_revision_id", "fk_task_approved_spec"),
        ("working_spec_revision_id", "fk_task_working_spec"),
    ):
        op.drop_constraint(constraint, "task", type_="foreignkey")
        op.drop_column("task", column)
    op.drop_constraint("ck_task_spec_state", "task", type_="check")
    op.drop_column("task", "spec_state")
