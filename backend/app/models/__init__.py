"""ORM models.

Importing this package registers all models on ``Base.metadata`` so Alembic
autogeneration and migrations see the complete schema.
"""

from app.models.ai_profile import AIProfile
from app.models.attachment import ATTACHMENT_KINDS, Attachment
from app.models.audit import AuditEvent
from app.models.auth import (
    ApiToken,
    AuthSession,
    LoginAttempt,
    LoginChallenge,
    TotpBackupCode,
)
from app.models.base import Base, TimestampMixin, UuidPrimaryKeyMixin
from app.models.collab import (
    DECISION_KINDS,
    PROPOSAL_STATUSES,
    Decision,
    Discussion,
    Message,
    MessageRevision,
    Proposal,
    TaskVote,
)
from app.models.colleague_runtime import (
    PROPOSAL_STATES,
    RUN_STATES,
    ColleagueRun,
    ColleagueToolCall,
    ContextManifest,
    TaskProposal,
)
from app.models.document import (
    DOCUMENT_CATEGORIES,
    DOCUMENT_SOURCE_KINDS,
    DOCUMENT_STATUSES,
    Document,
    DocumentLink,
    DocumentRevision,
)
from app.models.gateway import (
    BUDGET_PERIODS,
    BUDGET_SCOPES,
    COLLEAGUE_STATUSES,
    PROVIDER_KINDS,
    RUN_PURPOSES,
    RUN_STATUSES,
    Colleague,
    ColleagueRevision,
    ModelBudget,
    ModelConfig,
    ModelProvider,
    ModelRun,
)
from app.models.human_account import HumanAccount
from app.models.idea import (
    ARCHIVED_IDEA_STATUSES,
    IDEA_STATUSES,
    Idea,
    IdeaDecision,
    IdeaMessage,
)
from app.models.instance_settings import STOP_SCOPES, InstanceSettings
from app.models.invitation import Invitation
from app.models.membership import Membership
from app.models.management import ManagementConsultation
from app.models.participant import Participant
from app.models.pipeline import JOB_STATUSES, IdempotencyKey, Job, OutboxEvent
from app.models.project import PROJECT_STATUSES, Project
from app.models.project_policy import MERGE_POLICIES, ProjectPolicy
from app.models.repository import (
    GIT_FACT_KINDS,
    PUBLICATION_CHECKS_STATES,
    PUBLICATION_METHODS,
    GitFact,
    Publication,
    RepositoryBinding,
    RepositoryMetadata,
)
from app.models.task import (
    AUTONOMY_LEVELS,
    FORMALITY_LEVELS,
    RISK_LEVELS,
    TASK_STATES,
    Task,
)
from app.models.structure import (
    DIRECTION_STATES,
    DIRECTION_CODE_PATTERN,
    TASK_LINK_KINDS,
    Direction,
    TaskLink,
)
from app.models.work import (
    APPROVAL_DECISIONS,
    APPROVAL_KINDS,
    REVIEW_VERDICTS,
    RUN_KINDS,
    Approval,
    Assignment,
    AssignmentBlocker,
    Evidence,
    Review,
    Run,
    SpecRevision,
    Submission,
    TaskEvent,
)

__all__ = [
    "AIProfile",
    "ApiToken",
    "Approval",
    "APPROVAL_DECISIONS",
    "APPROVAL_KINDS",
    "ATTACHMENT_KINDS",
    "Attachment",
    "Assignment",
    "AssignmentBlocker",
    "AuditEvent",
    "AuthSession",
    "AUTONOMY_LEVELS",
    "Base",
    "BUDGET_PERIODS",
    "BUDGET_SCOPES",
    "Colleague",
    "ColleagueRevision",
    "ColleagueRun",
    "ColleagueToolCall",
    "COLLEAGUE_STATUSES",
    "ContextManifest",
    "Decision",
    "DECISION_KINDS",
    "Direction",
    "DIRECTION_CODE_PATTERN",
    "DIRECTION_STATES",
    "Discussion",
    "DOCUMENT_SOURCE_KINDS",
    "DOCUMENT_CATEGORIES",
    "DOCUMENT_STATUSES",
    "Document",
    "DocumentLink",
    "DocumentRevision",
    "Evidence",
    "FORMALITY_LEVELS",
    "GIT_FACT_KINDS",
    "GitFact",
    "HumanAccount",
    "Idea",
    "IdeaDecision",
    "IdeaMessage",
    "IDEA_STATUSES",
    "ARCHIVED_IDEA_STATUSES",
    "IdempotencyKey",
    "ModelBudget",
    "ModelConfig",
    "ModelProvider",
    "ModelRun",
    "PROVIDER_KINDS",
    "RUN_PURPOSES",
    "RUN_STATUSES",
    "InstanceSettings",
    "Invitation",
    "Job",
    "JOB_STATUSES",
    "LoginAttempt",
    "LoginChallenge",
    "Membership",
    "ManagementConsultation",
    "MERGE_POLICIES",
    "Message",
    "MessageRevision",
    "OutboxEvent",
    "Participant",
    "PROPOSAL_STATES",
    "PROPOSAL_STATUSES",
    "PROJECT_STATUSES",
    "Project",
    "ProjectPolicy",
    "Proposal",
    "PUBLICATION_CHECKS_STATES",
    "PUBLICATION_METHODS",
    "Publication",
    "RepositoryBinding",
    "RepositoryMetadata",
    "Review",
    "REVIEW_VERDICTS",
    "RISK_LEVELS",
    "Run",
    "RUN_KINDS",
    "RUN_STATES",
    "SpecRevision",
    "STOP_SCOPES",
    "Submission",
    "Task",
    "TASK_STATES",
    "TaskEvent",
    "TaskLink",
    "TASK_LINK_KINDS",
    "TaskProposal",
    "TaskVote",
    "TimestampMixin",
    "TotpBackupCode",
    "UuidPrimaryKeyMixin",
]
