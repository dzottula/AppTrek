"""Task structure: directions, parents, semantic links, manual dependencies.

Revision ID: 0044_task_structure
Revises: 0043_strategy_chat
Create Date: 2026-12-29

Adds a project-scoped ``direction`` grouping tasks under a short code, two
optional columns on ``task`` (``direction_id`` and ``parent_task_id``), a
``task_link`` table for semantic (non-blocking) ``related``/``continuation``
relations, and turns ``task_dependency.batch_id`` nullable so a manual
dependency can exist without an executor batch (``created_by``/``created_at``
record who added it). Existing rows keep NULL in the new columns and batch
dependencies stay untouched.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0044_task_structure"
down_revision: str | None = "0043_strategy_chat"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "direction",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "project_id",
            UUID(as_uuid=True),
            sa.ForeignKey("project.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("code", sa.String(16), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column(
            "state",
            sa.String(16),
            nullable=False,
            server_default=sa.text("'active'"),
        ),
        sa.Column(
            "origin_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "created_by",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "version",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
        sa.CheckConstraint(
            "state IN ('active', 'paused', 'archived')", name="ck_direction_state"
        ),
        sa.CheckConstraint(
            "code ~ '^[A-Z][A-Z0-9_-]{0,15}$'", name="ck_direction_code"
        ),
        sa.CheckConstraint("version >= 1", name="ck_direction_version_positive"),
        sa.UniqueConstraint("project_id", "code", name="uq_direction_project_code"),
    )
    op.create_index(
        "ix_direction_project_state", "direction", ["project_id", "state"]
    )

    op.add_column(
        "task",
        sa.Column(
            "direction_id",
            UUID(as_uuid=True),
            sa.ForeignKey("direction.id", ondelete="SET NULL", name="fk_task_direction"),
            nullable=True,
        ),
    )
    op.add_column(
        "task",
        sa.Column(
            "parent_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="SET NULL", name="fk_task_parent"),
            nullable=True,
        ),
    )
    op.create_check_constraint(
        "ck_task_parent_not_self",
        "task",
        "parent_task_id IS NULL OR parent_task_id <> id",
    )
    op.create_index("ix_task_direction", "task", ["direction_id"])
    op.create_index("ix_task_parent", "task", ["parent_task_id"])

    op.create_table(
        "task_link",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "project_id",
            UUID(as_uuid=True),
            sa.ForeignKey("project.id", ondelete="CASCADE", name="fk_task_link_project"),
            nullable=False,
        ),
        sa.Column(
            "source_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="CASCADE", name="fk_task_link_source"),
            nullable=False,
        ),
        sa.Column(
            "target_task_id",
            UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="CASCADE", name="fk_task_link_target"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column(
            "created_by",
            UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT", name="fk_task_link_created_by"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "source_task_id <> target_task_id", name="ck_task_link_distinct"
        ),
        sa.CheckConstraint(
            "kind IN ('continuation', 'related')", name="ck_task_link_kind"
        ),
        sa.UniqueConstraint(
            "source_task_id", "target_task_id", "kind", name="uq_task_link_pair"
        ),
    )
    op.create_index("ix_task_link_project", "task_link", ["project_id"])
    op.create_index("ix_task_link_source", "task_link", ["source_task_id"])
    op.create_index("ix_task_link_target", "task_link", ["target_task_id"])

    op.alter_column("task_dependency", "batch_id", existing_type=UUID(as_uuid=True), nullable=True)
    op.add_column(
        "task_dependency",
        sa.Column(
            "created_by",
            UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_task_dependency_created_by",
        "task_dependency",
        "participant",
        ["created_by"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.add_column(
        "task_dependency",
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=True,
        ),
    )
    op.alter_column("task_dependency", "created_at", server_default=sa.func.now())


def downgrade() -> None:
    op.execute("LOCK TABLE direction, task, task_link, task_dependency IN ACCESS EXCLUSIVE MODE")
    populated = op.get_bind().scalar(sa.text("""
        SELECT EXISTS (SELECT 1 FROM direction)
            OR EXISTS (SELECT 1 FROM task_link)
            OR EXISTS (SELECT 1 FROM task WHERE direction_id IS NOT NULL OR parent_task_id IS NOT NULL)
            OR EXISTS (
                SELECT 1 FROM task_dependency
                WHERE batch_id IS NULL OR created_by IS NOT NULL OR created_at IS NOT NULL
            )
    """))
    if populated:
        raise RuntimeError("Restore a verified backup to roll back task structure data.")
    op.drop_column("task_dependency", "created_at")
    op.drop_constraint("fk_task_dependency_created_by", "task_dependency", type_="foreignkey")
    op.drop_column("task_dependency", "created_by")
    op.alter_column("task_dependency", "batch_id", existing_type=UUID(as_uuid=True), nullable=False)

    op.drop_table("task_link")
    op.drop_constraint("ck_task_parent_not_self", "task", type_="check")
    op.drop_constraint("fk_task_parent", "task", type_="foreignkey")
    op.drop_column("task", "parent_task_id")
    op.drop_constraint("fk_task_direction", "task", type_="foreignkey")
    op.drop_column("task", "direction_id")
    op.drop_table("direction")
