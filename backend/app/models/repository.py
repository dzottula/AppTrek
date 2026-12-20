"""Repository metadata and the GitHub adapter facts.

``repository_metadata`` is the descriptive list a project may carry. The
``repository_binding`` is the single verified GitHub connection used by the
adapter (ADR-014/ADR-022). ``git_fact`` is an append-only journal of everything
the adapter observed: a claim is never trusted without a fetched fact carrying
its time and sha. ``publication`` records a merge that was confirmed either by
GitHub or by an explicit manual confirmation.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

GIT_FACT_KINDS = (
    "commit",
    "compare",
    "checks",
    "branch_protection",
    "pull_request",
)
PUBLICATION_METHODS = (
    "github_confirmed",
    "manual",
    "manual_confirmation",
    "manual_claim",
)
PUBLICATION_CHECKS_STATES = ("success", "failure", "pending", "unknown")
PUBLICATION_STATES = (
    "pending",
    "claimed",
    "confirmed",
    "needs_attention",
    "reconcile_failed",
)


class RepositoryMetadata(Base):
    __tablename__ = "repository_metadata"
    __table_args__ = (
        Index(
            "uq_repository_primary_project",
            "project_id",
            unique=True,
            postgresql_where=text("is_primary"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    provider: Mapped[str] = mapped_column(String(64), nullable=False)
    url: Mapped[str] = mapped_column(String(1024), nullable=False)
    default_branch: Mapped[str] = mapped_column(
        String(255), nullable=False, server_default=text("'main'")
    )
    is_primary: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class RepositoryBinding(Base):
    """The single GitHub connection configured for a project.

    Only the Fernet ciphertext of the access token is stored; the plaintext is
    decrypted in memory for one outbound request and never logged or persisted
    in a ``git_fact``.
    """

    __tablename__ = "repository_binding"
    __table_args__ = (
        UniqueConstraint("project_id", name="uq_repository_binding_project"),
        CheckConstraint("provider IN ('github')", name="ck_repository_binding_provider"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    provider: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'github'")
    )
    owner: Mapped[str] = mapped_column(String(255), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    base_branch: Mapped[str] = mapped_column(
        String(255), nullable=False, server_default=text("'main'")
    )
    token_encrypted: Mapped[str | None] = mapped_column(
        String(2048), nullable=True
    )
    api_base_url: Mapped[str] = mapped_column(
        String(500),
        nullable=False,
        server_default=text("'https://api.github.com'"),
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


class GitFact(Base):
    """Append-only observation returned by the GitHub API.

    ``ok`` describes the request itself; a missing commit or branch protection
    is still a successfully observed fact. ``payload`` is truncated before it is
    stored and never contains the access token.
    """

    __tablename__ = "git_fact"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('commit', 'compare', 'checks', "
            "'branch_protection', 'pull_request')",
            name="ck_git_fact_kind",
        ),
        Index("ix_git_fact_project_fetched", "project_id", "fetched_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    subject: Mapped[str] = mapped_column(String(255), nullable=False)
    payload: Mapped[dict] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    fetched_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    ok: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)


class Publication(Base):
    """A merge observed in the base branch (or manually confirmed)."""

    __tablename__ = "publication"
    __table_args__ = (
        UniqueConstraint(
            "task_id", "merged_sha", name="uq_publication_task_merged_sha"
        ),
        CheckConstraint(
            "method IN ('github_confirmed', 'manual', "
            "'manual_confirmation', 'manual_claim')",
            name="ck_publication_method",
        ),
        CheckConstraint(
            "checks_state IN ('success', 'failure', 'pending', 'unknown')",
            name="ck_publication_checks_state",
        ),
        CheckConstraint(
            "state IN ('pending', 'claimed', 'confirmed', "
            "'needs_attention', 'reconcile_failed')",
            name="ck_publication_state",
        ),
        Index("ix_publication_project", "project_id"),
        Index("ix_publication_task", "task_id"),
        Index(
            "ix_publication_state_reconcile", "state", "last_reconcile_at"
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), nullable=False
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("task.id", ondelete="CASCADE"), nullable=False
    )
    submission_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("submission.id", ondelete="SET NULL"), nullable=True
    )
    assignment_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("assignment.id", ondelete="SET NULL"), nullable=True
    )
    spec_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("spec_revision.id", ondelete="SET NULL"), nullable=True
    )
    branch: Mapped[str] = mapped_column(String(255), nullable=False)
    head_sha: Mapped[str] = mapped_column(String(64), nullable=False)
    base_branch: Mapped[str] = mapped_column(String(255), nullable=False)
    merged_sha: Mapped[str] = mapped_column(String(64), nullable=False)
    reviewed_head_sha: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    repo_full_name: Mapped[str | None] = mapped_column(
        String(512), nullable=True
    )
    base_branch_snapshot: Mapped[str | None] = mapped_column(
        String(255), nullable=True
    )
    base_sha_at_create: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    base_sha_at_confirm: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    ancestry_proof: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    reason: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    # Nullable and without a default: only a confirmed publication has a
    # confirmation time, a pending one must stay NULL until it is verified.
    confirmed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    confirmed_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("participant.id", ondelete="RESTRICT"), nullable=False
    )
    method: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default=text("'github_confirmed'")
    )
    checks_state: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'unknown'")
    )
    # A reported merge is ``pending`` until GitHub confirms it (polling) or a
    # human confirms it manually. ``reconcile_failed`` stops the poller after
    # ``PUBLICATION_POLL_MAX_ATTEMPTS`` and surfaces the reason in the UI.
    state: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'confirmed'")
    )
    reconcile_attempts: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("0")
    )
    last_reconcile_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    reconcile_error: Mapped[str | None] = mapped_column(
        String(128), nullable=True
    )
