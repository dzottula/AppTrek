"""ТЗ-02.1 пакет B: политика и приёмка.

Revision ID: 0010_hardening_b
Revises: 0009_hardening_a
Create Date: 2026-12-13

Adds the delegated authority ceiling to assignments, binds approvals to an
immutable subject, binds evidence to an exact submission/criterion with a
pass/fail/not-run status, records explicit resolutions of blocking reviews,
tracks submission executor/delegation provenance, and adds message moderation
fields. Existing approvals are invalidated on upgrade so they cannot be
mistaken for approvals of the new subject model.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0010_hardening_b"
down_revision: str | None = "0009_hardening_a"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "assignment",
        sa.Column("autonomy_ceiling", sa.String(length=8), nullable=True),
    )
    op.create_check_constraint(
        "ck_assignment_autonomy_ceiling",
        "assignment",
        "autonomy_ceiling IS NULL OR autonomy_ceiling IN ('a0', 'a1', 'a2', 'a3')",
    )

    op.add_column(
        "approval",
        sa.Column(
            "subject_kind",
            sa.String(length=32),
            server_default=sa.text("'task_profile'"),
            nullable=False,
        ),
    )
    op.add_column(
        "approval",
        sa.Column(
            "subject_snapshot",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=True,
        ),
    )
    op.add_column(
        "approval",
        sa.Column("invalidated_reason", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "approval",
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    # Approvals created before the subject model cannot be trusted as current.
    op.execute(
        """
        UPDATE approval
        SET invalidated_at = now(),
            invalidated_reason = 'migration'
        WHERE invalidated_at IS NULL
        """
    )

    op.add_column(
        "evidence",
        sa.Column(
            "submission_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_evidence_submission",
        "evidence",
        "submission",
        ["submission_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.add_column(
        "evidence",
        sa.Column("criterion", sa.String(length=200), nullable=True),
    )
    op.add_column(
        "evidence",
        sa.Column(
            "status",
            sa.String(length=16),
            server_default=sa.text("'not_run'"),
            nullable=False,
        ),
    )
    op.create_check_constraint(
        "ck_evidence_status",
        "evidence",
        "status IN ('passed', 'failed', 'not_run')",
    )
    op.add_column(
        "evidence",
        sa.Column(
            "source_kind",
            sa.String(length=32),
            server_default=sa.text("'manual'"),
            nullable=False,
        ),
    )
    op.add_column(
        "evidence",
        sa.Column("source_ref", sa.String(length=1024), nullable=True),
    )

    op.add_column(
        "submission",
        sa.Column(
            "executor_participant_id",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_submission_executor",
        "submission",
        "participant",
        ["executor_participant_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.add_column(
        "submission",
        sa.Column(
            "on_behalf_of",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_submission_on_behalf_of",
        "submission",
        "participant",
        ["on_behalf_of"],
        ["id"],
        ondelete="RESTRICT",
    )

    op.create_table(
        "review_resolution",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "review_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("review.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "task_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("task.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "resolved_by",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("participant.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.UniqueConstraint(
            "review_id", name="uq_review_resolution_review"
        ),
    )
    op.create_index(
        "ix_review_resolution_task", "review_resolution", ["task_id"]
    )

    op.add_column(
        "message",
        sa.Column("moderated_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        "message",
        sa.Column(
            "moderated_by",
            postgresql.UUID(as_uuid=True),
            nullable=True,
        ),
    )
    op.create_foreign_key(
        "fk_message_moderated_by",
        "message",
        "participant",
        ["moderated_by"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.add_column(
        "message",
        sa.Column("moderation_reason", sa.String(length=255), nullable=True),
    )
    op.add_column(
        "message",
        sa.Column("hidden_at", sa.DateTime(timezone=True), nullable=True),
    )

    op.execute(
        "CREATE TRIGGER trg_review_resolution_append_only "
        "BEFORE UPDATE OR DELETE ON review_resolution "
        "FOR EACH ROW EXECUTE FUNCTION apptrek_forbid_mutation();"
    )


def downgrade() -> None:
    op.execute(
        "DROP TRIGGER IF EXISTS trg_review_resolution_append_only "
        "ON review_resolution;"
    )

    op.drop_column("message", "hidden_at")
    op.drop_column("message", "moderation_reason")
    op.drop_constraint(
        "fk_message_moderated_by", "message", type_="foreignkey"
    )
    op.drop_column("message", "moderated_by")
    op.drop_column("message", "moderated_at")

    op.drop_index(
        "ix_review_resolution_task", table_name="review_resolution"
    )
    op.drop_table("review_resolution")

    op.drop_constraint(
        "fk_submission_on_behalf_of", "submission", type_="foreignkey"
    )
    op.drop_column("submission", "on_behalf_of")
    op.drop_constraint(
        "fk_submission_executor", "submission", type_="foreignkey"
    )
    op.drop_column("submission", "executor_participant_id")

    op.drop_column("evidence", "source_ref")
    op.drop_column("evidence", "source_kind")
    op.drop_constraint(
        "ck_evidence_status", "evidence", type_="check"
    )
    op.drop_column("evidence", "status")
    op.drop_column("evidence", "criterion")
    op.drop_constraint(
        "fk_evidence_submission", "evidence", type_="foreignkey"
    )
    op.drop_column("evidence", "submission_id")

    op.drop_column("approval", "expires_at")
    op.drop_column("approval", "invalidated_reason")
    op.drop_column("approval", "subject_snapshot")
    op.drop_column("approval", "subject_kind")

    op.drop_constraint(
        "ck_assignment_autonomy_ceiling", "assignment", type_="check"
    )
    op.drop_column("assignment", "autonomy_ceiling")
