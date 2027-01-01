"""Chat attachments: staged uploads bound to channel messages.

Revision ID: 0052_chat_attachments
Revises: 0051_mgt02_spec_workflow
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0052_chat_attachments"
down_revision = "0051_mgt02_spec_workflow"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "attachment",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "uploader_participant_id", postgresql.UUID(as_uuid=True), nullable=False
        ),
        sa.Column("message_id", postgresql.UUID(as_uuid=True)),
        sa.Column("discussion_id", postgresql.UUID(as_uuid=True)),
        sa.Column("filename", sa.String(255), nullable=False),
        sa.Column("mime", sa.String(100), nullable=False),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("text_content", sa.Text()),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True)),
        sa.ForeignKeyConstraint(["project_id"], ["project.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["uploader_participant_id"], ["participant.id"], ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(["message_id"], ["message.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(
            ["discussion_id"], ["discussion.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint("kind IN ('image', 'text')", name="ck_attachment_kind"),
        sa.CheckConstraint(
            "size_bytes > 0 AND size_bytes <= 5242880", name="ck_attachment_size"
        ),
        sa.CheckConstraint(
            "(kind = 'image' AND text_content IS NULL) "
            "OR (kind = 'text' AND text_content IS NOT NULL)",
            name="ck_attachment_content",
        ),
        sa.CheckConstraint(
            "message_id IS NOT NULL OR expires_at IS NOT NULL",
            name="ck_attachment_staged_expiry",
        ),
    )
    op.create_index("ix_attachment_project", "attachment", ["project_id"])
    op.create_index("ix_attachment_message", "attachment", ["message_id"])
    op.create_index("ix_attachment_discussion", "attachment", ["discussion_id"])


def downgrade() -> None:
    op.drop_index("ix_attachment_discussion", table_name="attachment")
    op.drop_index("ix_attachment_message", table_name="attachment")
    op.drop_index("ix_attachment_project", table_name="attachment")
    op.drop_table("attachment")
