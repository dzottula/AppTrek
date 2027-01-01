"""Model Gateway domain: providers, model configs, colleagues, runs, budgets.

Identity rules (ADR-050): a colleague has a permanent UUID and an append-only
revision history. Changing the model creates a new ``colleague_revision``; the
previous revision is never mutated (enforced by a trigger in the migration).
Provider API keys are stored only as Fernet ciphertext and are never exposed.
"""

import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

PROVIDER_KINDS = ('openai_compatible', 'openai_responses', 'anthropic_messages', 'chatgpt_plan')
# DOG-01: three lifecycle states. ``disabled`` is a reversible pause,
# ``archived`` is a team exit that keeps identity and history.
COLLEAGUE_STATUSES = ("active", "disabled", "archived")
# ADR-057: ``internal`` is managed by the AppTrek runtime (model provider
# binding required); ``external`` works through an external harness and never
# receives an AppTrek model call. The kind organizes the work, it grants no
# rights and does not change team standing.
COLLEAGUE_KINDS = ("internal", "external")
RUN_PURPOSES = ("chat", "proposal", "summary", "review")
RUN_STATUSES = ("ok", "error", "timeout", "blocked")
BUDGET_SCOPES = ("installation", "project")
BUDGET_PERIODS = ("monthly",)


class ModelProvider(Base):
    __tablename__ = "model_provider"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('openai_compatible', 'openai_responses', 'anthropic_messages', 'chatgpt_plan')", name="ck_model_provider_kind"
        ),
        CheckConstraint(
            "(kind='openai_compatible' OR (kind='chatgpt_plan') = (api_key_encrypted IS NULL))",
            name="ck_provider_auth",
        ),
        CheckConstraint(
            "timeout_seconds > 0", name="ck_model_provider_timeout_positive"
        ),
        CheckConstraint(
            "max_output_tokens > 0",
            name="ck_model_provider_max_tokens_positive",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    name: Mapped[str] = mapped_column(String(200), nullable=False, unique=True)
    kind: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'openai_compatible'")
    )
    auth_method: Mapped[str] = mapped_column(String(16), Computed(
        "CASE WHEN kind='chatgpt_plan' THEN 'siwc' WHEN api_key_encrypted IS NULL THEN 'none' ELSE 'api_key' END"))
    base_url: Mapped[str] = mapped_column(String(500), nullable=False)
    # Fernet ciphertext; the plaintext key never leaves the service boundary.
    api_key_encrypted: Mapped[str | None] = mapped_column(
        Text, nullable=True
    )
    timeout_seconds: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("30")
    )
    max_output_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Unknown pricing never silently becomes zero. A call may proceed only when
    # the provider explicitly allows it, and then reserves this fixed amount.
    allow_unknown_cost: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    unknown_cost_reserve: Mapped[Decimal] = mapped_column(
        Numeric(18, 6), nullable=False, server_default=text("0")
    )
    is_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("true")
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )


class ModelConfig(Base):
    __tablename__ = "model_config"
    __table_args__ = (
        UniqueConstraint(
            "provider_id", "model_id", name="uq_model_config_provider_model"
        ),
        CheckConstraint(
            "context_window > 0", name="ck_model_config_context_positive"
        ),
        CheckConstraint(
            "context_window_declared > 0", name="ck_model_config_context_declared_positive"
        ),
        CheckConstraint(
            "max_output_tokens > 0", name="ck_model_config_max_output_positive"
        ),
        CheckConstraint(
            "cost_input_per_1k >= 0",
            name="ck_model_config_cost_input_nonnegative",
        ),
        CheckConstraint(
            "cost_output_per_1k >= 0",
            name="ck_model_config_cost_output_nonnegative",
        ),
        Index("ix_model_config_provider", "provider_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    provider_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("model_provider.id", ondelete="CASCADE"), nullable=False
    )
    # Exactly as the provider knows it; never normalized or substituted.
    model_id: Mapped[str] = mapped_column(String(255), nullable=False)
    display_name: Mapped[str] = mapped_column(String(200), nullable=False)
    capabilities: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    context_window: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("8192")
    )
    runtime_context: Mapped[int | None] = mapped_column(Integer)
    reported_output: Mapped[int | None] = mapped_column(Integer)
    catalog_present: Mapped[bool | None] = mapped_column(Boolean)
    manual_context: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    context_window_declared: Mapped[int | None] = mapped_column(Integer, nullable=True)
    max_output_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_default: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    is_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("true")
    )
    # ``NULL`` means the price is unknown; it must not be treated as free.
    cost_input_per_1k: Mapped[Decimal | None] = mapped_column(
        Numeric(18, 6), nullable=True
    )
    cost_output_per_1k: Mapped[Decimal | None] = mapped_column(
        Numeric(18, 6), nullable=True
    )
    currency: Mapped[str] = mapped_column(
        String(3), nullable=False, server_default=text("'USD'")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Colleague(Base):
    __tablename__ = "colleague"
    seat_version: Mapped[int] = mapped_column(Integer, deferred=True, nullable=False, server_default=text("1"))
    __table_args__ = (
        CheckConstraint(
            "status IN ('active', 'disabled', 'archived')",
            name="ck_colleague_status",
        ),
        CheckConstraint(
            "kind IN ('internal', 'external')",
            name="ck_colleague_kind"
        ),
        CheckConstraint(
            "handle ~ '^[a-z0-9_.-]{3,32}$'", name="ck_colleague_handle"
        ),
        # The system secretary (Даша) is unique per installation regardless of
        # status (ADR-050); the API rejects duplicates with 409 and this index
        # is the race safety net (migration 0042_colleague_system_secretary).
        Index(
            "uq_colleague_single_system_secretary",
            "is_system_secretary",
            unique=True,
            postgresql_where=text("is_system_secretary"),
        ),
        # 1:1 link between a colleague and its AI participant identity
        # (CR-08, ADR-050): two colleagues must never share one participant.
        Index(
            "uq_colleague_participant",
            "participant_id",
            unique=True,
            postgresql_where=text("participant_id IS NOT NULL"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    handle: Mapped[str] = mapped_column(String(32), nullable=False, unique=True)
    portrait_path: Mapped[str | None] = mapped_column(String(500), nullable=True)
    # System status only: the single system secretary seat (Даша). This is not
    # a working role and grants no working permissions.
    is_system_secretary: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'active'")
    )
    # ADR-057: how the colleague works. ``internal`` is driven by the AppTrek
    # runtime (Model Gateway); ``external`` executes delegated tasks through an
    # external harness in its own environment. Existing colleagues default to
    # ``internal`` for data backward compatibility.
    kind: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'internal'")
    )
    # Informational fields for an external colleague (DOG-01): the declared
    # external model and harness. Not an AppTrek provider binding, no rights,
    # and never treated as a confirmed model of execution.
    external_model: Mapped[str | None] = mapped_column(String(200), nullable=True)
    external_harness: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # The AI participant identity used to author colleague messages. Created
    # lazily so stage-1 colleagues without a participant keep working.
    participant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("participant.id", ondelete="SET NULL"),
        nullable=True,
    )
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class ColleagueRevision(Base):
    __tablename__ = "colleague_revision"
    __table_args__ = (
        UniqueConstraint(
            "colleague_id", "revision_number", name="uq_colleague_revision_number"
        ),
        CheckConstraint(
            "revision_number >= 1",
            name="ck_colleague_revision_number_positive",
        ),
        CheckConstraint(
            "max_tokens > 0", name="ck_colleague_revision_max_tokens_positive"
        ),
        CheckConstraint(
            "temperature >= 0 AND temperature <= 2",
            name="ck_colleague_revision_temperature_range",
        ),
        Index("ix_colleague_revision_colleague", "colleague_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    colleague_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("colleague.id", ondelete="CASCADE"), nullable=False
    )
    revision_number: Mapped[int] = mapped_column(Integer, nullable=False)
    # Nullable for external colleagues (ADR-057): a persona-only revision or a
    # revision without an AppTrek model binding is valid for them.
    persona_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    model_config_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("model_config.id", ondelete="RESTRICT"), nullable=True
    )
    temperature: Mapped[Decimal] = mapped_column(
        Numeric(4, 3), nullable=False, server_default=text("0.7")
    )
    max_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class ModelRun(Base):
    __tablename__ = "model_run"
    management_run_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("colleague_run.id", ondelete="CASCADE"), unique=True)
    management_answer: Mapped[str | None] = mapped_column(Text)
    # KNOW-04.2 F3: the chat turn this call belongs to. Unlike the unique
    # management link, several gateway calls of one secretary turn all point
    # at their run, so the channel can aggregate per-turn usage. Deliberately
    # a plain UUID without a FK: chat-turn rows are written mid-turn through
    # the short-lived journal session, while the worker keeps the
    # ``colleague_run`` row FOR UPDATE for the whole turn — an FK insert would
    # block on the KEY SHARE it takes (same hazard as ``colleague_run_stop``).
    chat_run_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    __table_args__ = (
        CheckConstraint(
            "purpose IN ('chat', 'proposal', 'summary', 'review')",
            name="ck_model_run_purpose",
        ),
        CheckConstraint(
            "status IN ('ok', 'error', 'timeout', 'blocked')",
            name="ck_model_run_status",
        ),
        Index("ix_model_run_created_at", "created_at"),
        Index("ix_model_run_project", "project_id"),
        Index("ix_model_run_colleague", "colleague_id"),
        Index("ix_model_run_chat_run", "chat_run_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    colleague_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague.id", ondelete="SET NULL"),
        nullable=True,
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("project.id", ondelete="SET NULL"),
        nullable=True,
    )
    purpose: Mapped[str] = mapped_column(String(16), nullable=False)
    provider_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("model_provider.id", ondelete="RESTRICT"), nullable=False
    )
    requested_model_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # Actual identifier reported by the provider; ``unknown`` if it did not say.
    actual_model_id: Mapped[str] = mapped_column(
        String(255), nullable=False, server_default=text("'unknown'")
    )
    config_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("colleague_revision.id", ondelete="SET NULL"),
        nullable=True,
    )
    prompt_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    completion_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cost_amount: Mapped[Decimal | None] = mapped_column(
        Numeric(18, 6), nullable=True
    )
    currency: Mapped[str | None] = mapped_column(String(3), nullable=True)
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Set when a price was unknown and the provider allowed the call anyway.
    cost_unknown: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    # Budget period the run was charged against (fixed at reservation time).
    budget_period: Mapped[str | None] = mapped_column(String(16), nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # SHA-256 of the exact prompt; no secrets or bodies are retained.
    request_fingerprint: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class ChatPlan(Base):
    """Provider account binding. Only ciphertext may contain OAuth state or credentials."""

    __tablename__ = "chat_plan"
    provider_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("model_provider.id"), primary_key=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("project.id"), unique=True)
    colleague_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("colleague.id"), unique=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("participant.id"))
    host_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    pending: Mapped[str | None] = mapped_column(Text)
    credentials: Mapped[str | None] = mapped_column(Text)
    consent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ModelBudget(Base):
    __tablename__ = "model_budget"
    __table_args__ = (
        CheckConstraint(
            "scope IN ('installation', 'project')", name="ck_model_budget_scope"
        ),
        CheckConstraint(
            "period IN ('monthly')", name="ck_model_budget_period"
        ),
        CheckConstraint(
            "limit_amount >= 0", name="ck_model_budget_limit_nonnegative"
        ),
        CheckConstraint(
            "spent_amount >= 0", name="ck_model_budget_spent_nonnegative"
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    scope: Mapped[str] = mapped_column(String(16), nullable=False)
    scope_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), nullable=True
    )
    period: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'monthly'")
    )
    limit_amount: Mapped[Decimal] = mapped_column(
        Numeric(18, 6), nullable=False, server_default=text("0")
    )
    spent_amount: Mapped[Decimal] = mapped_column(
        Numeric(18, 6), nullable=False, server_default=text("0")
    )
    currency: Mapped[str] = mapped_column(
        String(3), nullable=False, server_default=text("'USD'")
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )
