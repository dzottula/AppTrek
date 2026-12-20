"""ТЗ-02.1 пакет A: безопасность и идентичность.

Revision ID: 0009_hardening_a
Revises: 0008_git_adapter
Create Date: 2026-12-13

Adds the second-factor binding columns for invitations, the TOTP attempt kind,
and the partial unique index that guarantees a single active human owner per
project. Duplicate owners created by older code are demoted before the index is
built so the migration is safe on existing data.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0009_hardening_a"
down_revision: str | None = "0008_git_adapter"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "login_challenge",
        sa.Column(
            "purpose",
            sa.String(length=16),
            server_default=sa.text("'login'"),
            nullable=False,
        ),
    )
    op.add_column(
        "login_challenge",
        sa.Column(
            "invitation_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.add_column(
        "login_challenge",
        sa.Column(
            "attempts",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
    )
    op.add_column(
        "login_challenge",
        sa.Column(
            "locked_at",
            sa.DateTime(timezone=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_login_challenge_invitation",
        "login_challenge",
        "invitation",
        ["invitation_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.create_index(
        "ix_login_challenge_invitation_id",
        "login_challenge",
        ["invitation_id"],
    )

    op.add_column(
        "login_attempt",
        sa.Column(
            "kind",
            sa.String(length=16),
            server_default=sa.text("'password'"),
            nullable=False,
        ),
    )
    op.create_index(
        "ix_login_attempt_kind_email_time",
        "login_attempt",
        ["kind", "email", "occurred_at"],
    )
    op.create_index(
        "ix_login_attempt_kind_ip_time",
        "login_attempt",
        ["kind", "ip", "occurred_at"],
    )

    # Keep the earliest active owner of each project and demote the rest.
    op.execute(
        """
        UPDATE membership AS m
        SET role = 'admin'
        WHERE m.scope_kind = 'project'
          AND m.role = 'owner'
          AND m.archived_at IS NULL
          AND m.id NOT IN (
              SELECT DISTINCT ON (scope_id) id
              FROM membership
              WHERE scope_kind = 'project'
                AND role = 'owner'
                AND archived_at IS NULL
              ORDER BY scope_id, created_at, id
          )
        """
    )
    # Keep the project row pointing at the owner that survived the cleanup.
    op.execute(
        """
        UPDATE project AS p
        SET owner_participant_id = m.participant_id
        FROM membership AS m
        WHERE m.scope_kind = 'project'
          AND m.scope_id = p.id
          AND m.role = 'owner'
          AND m.archived_at IS NULL
          AND p.owner_participant_id IS DISTINCT FROM m.participant_id
        """
    )
    op.create_index(
        "uq_membership_project_owner",
        "membership",
        ["scope_id"],
        unique=True,
        postgresql_where=sa.text(
            "scope_kind = 'project' AND role = 'owner' "
            "AND archived_at IS NULL"
        ),
    )


def downgrade() -> None:
    op.drop_index("uq_membership_project_owner", table_name="membership")
    op.drop_index("ix_login_attempt_kind_ip_time", table_name="login_attempt")
    op.drop_index(
        "ix_login_attempt_kind_email_time", table_name="login_attempt"
    )
    op.drop_column("login_attempt", "kind")
    op.drop_index(
        "ix_login_challenge_invitation_id", table_name="login_challenge"
    )
    op.drop_constraint(
        "fk_login_challenge_invitation",
        "login_challenge",
        type_="foreignkey",
    )
    op.drop_column("login_challenge", "locked_at")
    op.drop_column("login_challenge", "attempts")
    op.drop_column("login_challenge", "invitation_id")
    op.drop_column("login_challenge", "purpose")
