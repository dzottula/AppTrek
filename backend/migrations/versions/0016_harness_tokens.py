"""External harness: project-scoped tokens and assignment leases (ТЗ-03 D1).

Revision ID: 0016_harness_tokens
Revises: 0015_authority_criteria
Create Date: 2026-12-14

Adds the project/assignment scope to ``api_token`` so the external L1 harness
can pull, claim, submit and report blockers without a browser cookie, plus the
lease columns on ``assignment`` and the append-only ``assignment_blocker``
table. Legacy browser-issued tokens keep ``project_id`` null; a check
constraint only requires a project for the new harness scopes.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0016_harness_tokens"
down_revision: str | None = "0015_authority_criteria"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_HARNESS_SCOPES = (
    "assignment:read",
    "assignment:claim",
    "submission:write",
    "blocker:write",
    "review:request",
)


def upgrade() -> None:
    op.add_column(
        "api_token",
        sa.Column(
            "project_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.add_column(
        "api_token",
        sa.Column(
            "assignment_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_api_token_project",
        "api_token",
        "project",
        ["project_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.create_foreign_key(
        "fk_api_token_assignment",
        "api_token",
        "assignment",
        ["assignment_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_api_token_project_id", "api_token", ["project_id"])
    op.create_index(
        "ix_api_token_assignment_id", "api_token", ["assignment_id"]
    )
    scope_list = ", ".join(f"'{scope}'" for scope in _HARNESS_SCOPES)
    op.create_check_constraint(
        "ck_api_token_harness_project",
        "api_token",
        "project_id IS NOT NULL "
        f"OR NOT (scopes && ARRAY[{scope_list}]::text[])",
    )

    op.add_column(
        "assignment",
        sa.Column(
            "version",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
    )
    op.add_column(
        "assignment",
        sa.Column(
            "claimed_at", sa.DateTime(timezone=True), nullable=True
        ),
    )
    op.add_column(
        "assignment",
        sa.Column(
            "lease_expires_at", sa.DateTime(timezone=True), nullable=True
        ),
    )
    op.add_column(
        "assignment",
        sa.Column(
            "last_activity_at", sa.DateTime(timezone=True), nullable=True
        ),
    )
    op.add_column(
        "assignment",
        sa.Column(
            "claim_token_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_assignment_claim_token",
        "assignment",
        "api_token",
        ["claim_token_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_assignment_claim_token", "assignment", ["claim_token_id"]
    )
    op.create_check_constraint(
        "ck_assignment_version_positive",
        "assignment",
        "version >= 1",
    )

    op.create_table(
        "assignment_blocker",
        sa.Column(
            "id", postgresql.UUID(as_uuid=True), primary_key=True
        ),
        sa.Column(
            "assignment_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column(
            "project_id",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column(
            "needs_human",
            sa.Boolean(),
            server_default=sa.text("true"),
            nullable=False,
        ),
        sa.Column(
            "links",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=True,
        ),
        sa.Column(
            "created_by",
            postgresql.UUID(as_uuid=True),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "resolved_at", sa.DateTime(timezone=True), nullable=True
        ),
        sa.Column(
            "resolved_by",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
        sa.Column("resolution_comment", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(
            ["assignment_id"],
            ["assignment.id"],
            name="fk_assignment_blocker_assignment",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["project.id"],
            name="fk_assignment_blocker_project",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["created_by"],
            ["participant.id"],
            name="fk_assignment_blocker_created_by",
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["resolved_by"],
            ["participant.id"],
            name="fk_assignment_blocker_resolved_by",
            ondelete="SET NULL",
        ),
    )
    op.create_index(
        "ix_assignment_blocker_assignment",
        "assignment_blocker",
        ["assignment_id"],
    )
    op.create_index(
        "ix_assignment_blocker_project",
        "assignment_blocker",
        ["project_id"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_assignment_blocker_project", table_name="assignment_blocker"
    )
    op.drop_index(
        "ix_assignment_blocker_assignment", table_name="assignment_blocker"
    )
    op.drop_table("assignment_blocker")

    op.drop_constraint(
        "ck_assignment_version_positive", "assignment", type_="check"
    )
    op.drop_index("ix_assignment_claim_token", table_name="assignment")
    op.drop_constraint(
        "fk_assignment_claim_token", "assignment", type_="foreignkey"
    )
    op.drop_column("assignment", "claim_token_id")
    op.drop_column("assignment", "last_activity_at")
    op.drop_column("assignment", "lease_expires_at")
    op.drop_column("assignment", "claimed_at")
    op.drop_column("assignment", "version")

    op.drop_constraint(
        "ck_api_token_harness_project", "api_token", type_="check"
    )
    op.drop_index("ix_api_token_assignment_id", table_name="api_token")
    op.drop_index("ix_api_token_project_id", table_name="api_token")
    op.drop_constraint(
        "fk_api_token_assignment", "api_token", type_="foreignkey"
    )
    op.drop_constraint(
        "fk_api_token_project", "api_token", type_="foreignkey"
    )
    op.drop_column("api_token", "assignment_id")
    op.drop_column("api_token", "project_id")
