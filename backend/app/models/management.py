"""Durable project management consultation and plan candidate."""
import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, Integer, String, Text, func, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class ManagementConsultation(Base):
    __tablename__ = "management_consultation"
    __table_args__ = (
        CheckConstraint(
            "state IN ('drafting', 'awaiting_opinion', 'awaiting_initiator', "
            "'awaiting_reply', 'awaiting_final', 'proposed', 'blocked', 'cancelled')",
            name="ck_management_consultation_state",
        ),
        CheckConstraint("clarification_count BETWEEN 0 AND 1", name="ck_management_consultation_clarification"),
        Index("ix_management_consultation_project_created", "project_id", "created_at"),
        Index(
            "uq_management_consultation_active_project", "project_id", unique=True,
            postgresql_where=text("state NOT IN ('proposed', 'blocked', 'cancelled')"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("project.id", ondelete="CASCADE"), nullable=False)
    discussion_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("discussion.id", ondelete="CASCADE"), nullable=False)
    request_message_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("message.id", ondelete="SET NULL"))
    initiator_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    lead_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    advisor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False)
    lead_version: Mapped[int] = mapped_column(Integer, nullable=False)
    advisor_version: Mapped[int] = mapped_column(Integer, nullable=False)
    policy_version: Mapped[int] = mapped_column(Integer, nullable=False)
    lead_model_revision_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("colleague_revision.id", ondelete="SET NULL"))
    advisor_model_revision_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("colleague_revision.id", ondelete="SET NULL"))
    base_plan_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    state: Mapped[str] = mapped_column(String(24), nullable=False, server_default=text("'drafting'"))
    expected_actor_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("participant.id", ondelete="RESTRICT"))
    clarification_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    draft: Mapped[dict | None] = mapped_column(JSONB)
    opinion: Mapped[dict | None] = mapped_column(JSONB)
    clarification: Mapped[dict | None] = mapped_column(JSONB)
    reply: Mapped[dict | None] = mapped_column(JSONB)
    final: Mapped[dict | None] = mapped_column(JSONB)
    source_refs: Mapped[list] = mapped_column(JSONB, nullable=False, server_default=text("'[]'"))
    context_snapshot: Mapped[dict] = mapped_column(JSONB, nullable=False, server_default=text("'{}'"))
    proposal_hash: Mapped[str | None] = mapped_column(String(64))
    error_code: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
