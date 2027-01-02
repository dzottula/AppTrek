"""Pydantic request/response schemas for identity and auth endpoints."""

import uuid
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

HANDLE_PATTERN = r"^[a-z0-9_.-]{3,32}$"
SLUG_PATTERN = r"^[a-z0-9][a-z0-9-]{1,63}$"

Handle = Annotated[
    str, StringConstraints(pattern=HANDLE_PATTERN, min_length=3, max_length=32)
]
DisplayName = Annotated[str, Field(min_length=1, max_length=200)]
Password = Annotated[str, Field(min_length=8, max_length=256)]
Email = Annotated[str, Field(min_length=3, max_length=320)]


class BootstrapRequest(BaseModel):
    handle: Handle | None = None
    display_name: DisplayName
    email: Email
    password: Password


class PasswordChangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    current_password: Password
    new_password: Password


class LoginRequest(BaseModel):
    email: Email
    password: str


class LoginTotpRequest(BaseModel):
    challenge_id: uuid.UUID
    code: Annotated[str, Field(min_length=1, max_length=64)]


class TotpVerifyRequest(BaseModel):
    code: Annotated[str, Field(min_length=1, max_length=64)]


class TotpDisableRequest(BaseModel):
    password: str


class ParticipantCreateRequest(BaseModel):
    handle: Handle | None = None
    display_name: DisplayName
    email: Email
    password: Password


class ParticipantPatchRequest(BaseModel):
    display_name: DisplayName | None = None
    archived: bool | None = None


FunctionName = Literal["manager", "architect", "coder", "reviewer"]
Team = dict[FunctionName, uuid.UUID | None]


class ProjectFunctionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected: dict[uuid.UUID, list[FunctionName]]
    functions: dict[uuid.UUID, list[FunctionName]]


class ProjectTeamMember(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["owner", "admin", "member", "viewer"]
    functions: list[FunctionName]


class ProjectTeamRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected: dict[uuid.UUID, ProjectTeamMember]
    members: dict[uuid.UUID, ProjectTeamMember]
    lead_id: uuid.UUID | None
    advisor_id: uuid.UUID | None
    lead_version: int
    advisor_version: int
    policy_version: int


class MembershipUpsertRequest(BaseModel):
    initial_function: FunctionName | None = None
    require_new: bool = False
    expected_role: str | None = None
    expected_functions: list[FunctionName] | None = None
    participant_id: uuid.UUID
    role: Annotated[str, Field(min_length=1, max_length=16)]


class ProjectOwnerTransferRequest(BaseModel):
    participant_id: uuid.UUID


class TokenCreateRequest(BaseModel):
    name: Annotated[str, Field(min_length=1, max_length=120)]
    scopes: list[str] = Field(default_factory=list)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)


class ProjectTokenCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=120)]
    scopes: list[str] = Field(min_length=1)
    assignment_id: uuid.UUID | None = None
    repository_fingerprint: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")] | None = None
    document_revision_ids: list[uuid.UUID] = Field(default_factory=list, max_length=16)
    expires_in_days: int = Field(default=30, ge=1, le=30)


class LeadCommand(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    project_id: uuid.UUID
    action: Literal["create", "plan", "start"]
    title: str | None = Field(default=None, min_length=1, max_length=300)
    description: str | None = Field(default=None, max_length=20000)
    task_id: uuid.UUID | None = None
    version: int | None = Field(default=None, ge=1, strict=True)
    assignee_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def fields_for_action(self):
        if self.action == "create":
            if not self.title or self.version or self.task_id or self.assignee_id:
                raise ValueError("create requires only title and optional description")
        elif (not self.task_id or not self.version or self.title or self.description is not None
              or (self.action == "start") != (self.assignee_id is not None)):
            raise ValueError("expected task_id, version and for start only assignee_id")
        return self


class HarnessClaimRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)


class HarnessRenewRequest(HarnessClaimRequest):
    work_started: bool = False


class HarnessPreflightRequest(HarnessClaimRequest):
    spec_revision_id: uuid.UUID
    manifest_sha256: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]


class HarnessCriterionReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: Annotated[str, Field(min_length=1, max_length=64)]
    status: Literal["passed", "failed", "not_run"] = "passed"


class HarnessEvidenceReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Annotated[str, Field(min_length=1, max_length=64)] = "harness"
    uri_or_text: Annotated[str, Field(min_length=1)]
    criterion: Annotated[str, Field(min_length=1, max_length=200)] | None = None
    hash: str | None = Field(default=None, max_length=128)
    status: Literal["passed", "failed", "not_run"] = "passed"


class HarnessSubmissionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)
    branch: Annotated[str, Field(min_length=1, max_length=255)]
    head_sha: Annotated[
        str, StringConstraints(pattern=r"^[0-9a-fA-F]{7,64}$")
    ]
    summary: Annotated[str, Field(min_length=1, max_length=20000)] | None = None
    report_markdown: Annotated[str, Field(min_length=1, max_length=30000)] | None = None
    links: list[Annotated[str, Field(min_length=1, max_length=1000)]] = Field(default_factory=list, max_length=20)
    criteria: list[HarnessCriterionReport] = Field(default_factory=list)
    evidence: list[HarnessEvidenceReport] = Field(default_factory=list)


class HarnessBlockerRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)
    reason: Annotated[str, Field(min_length=1, max_length=20000)]
    needs_human: bool = True
    links: list[str] = Field(default_factory=list, max_length=50)


class HarnessReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)


class BlockerResolveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    comment: Annotated[str, Field(min_length=1, max_length=20000)] | None = None


class InvitationCreateRequest(BaseModel):
    email: Email
    project_id: uuid.UUID | None = None
    role: Annotated[str, Field(min_length=1, max_length=16)]


class InvitationAcceptRequest(BaseModel):
    email: Email
    handle: Handle | None = None
    display_name: DisplayName | None = None
    password: Password
    token: Annotated[str, Field(min_length=1, max_length=256)] | None = None


class InvitationAcceptTotpRequest(BaseModel):
    challenge_id: uuid.UUID
    code: Annotated[str, Field(min_length=1, max_length=64)]
    token: Annotated[str, Field(min_length=1, max_length=256)] | None = None


RiskLevel = Literal["low", "medium", "high", "critical"]
AutonomyLevel = Literal["a0", "a1", "a2", "a3"]
FormalityLevel = Literal["l0", "l1", "l2"]
TaskCommand = Literal[
    "plan",
    "start",
    "submit_review",
    "approve",
    "request_changes",
    "reopen",
    "archive",
]
ReviewVerdict = Literal["approve", "request_changes", "reject"]


class RoleChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    previous: uuid.UUID | None
    candidate: uuid.UUID
    version: int = Field(ge=0, strict=True)


class IdentityChange(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    handle: Handle
    previous: Handle


class ProjectCreateRequest(BaseModel):
    lead_id: uuid.UUID | None = None
    slug: Annotated[
        str,
        StringConstraints(pattern=SLUG_PATTERN, min_length=2, max_length=64),
    ]
    name: Annotated[str, Field(min_length=1, max_length=200)]
    description: str | None = Field(default=None, max_length=4000)


class ProjectArchiveRequest(BaseModel):
    expected_version: int = Field(ge=1)


class TaskCreateRequest(BaseModel):
    complexity: int = Field(default=1, ge=1, le=3)
    priority: Literal["low", "normal", "high", "blocker"] = "normal"
    acceptance_criteria: str | None = Field(default=None, max_length=20000)
    team: Team | None = None
    title: Annotated[str, Field(min_length=1, max_length=300)]
    description: str | None = Field(default=None, max_length=20000)
    risk: RiskLevel = "low"
    autonomy: AutonomyLevel = "a1"
    formality: FormalityLevel = "l1"
    direction_id: uuid.UUID | None = None
    parent_task_id: uuid.UUID | None = None
    linked_task_id: uuid.UUID | None = None
    link_kind: Literal["related", "continuation"] | None = None
    spec_workflow: bool = False

    @model_validator(mode="after")
    def check_link(self):
        if (self.linked_task_id is None) != (self.link_kind is None):
            raise ValueError("linked_task_id and link_kind must be supplied together")
        return self


class TaskPatchRequest(BaseModel):
    team: Team | None = None
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=1)
    title: Annotated[str, Field(min_length=1, max_length=300)] | None = None
    description: str | None = Field(default=None, max_length=20000)


class TaskProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=1)
    risk: RiskLevel | None = None
    autonomy: AutonomyLevel | None = None
    formality: FormalityLevel | None = None
    reason: str | None = Field(default=None, max_length=255)


class TaskCommandRequest(BaseModel):
    command: TaskCommand
    expected_version: int = Field(ge=1)
    assignee_participant_id: uuid.UUID | None = None
    reason: str | None = Field(default=None, max_length=255)


CriterionKey = Annotated[str, Field(min_length=1, max_length=64)]


class CriterionSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: CriterionKey
    title: Annotated[str, Field(min_length=1, max_length=200)]
    required: bool = True
    evidence_kind: Annotated[str, Field(min_length=1, max_length=64)] = "manual"


class SpecRevisionCreateRequest(BaseModel):
    body: Annotated[str, Field(min_length=1)]
    expected_version: int = Field(ge=1)
    criteria: list[CriterionSpec] | None = None
    use_spec_workflow: bool = False


class SpecDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=1)
    decision: Literal["discuss", "return", "approve"]
    reason: str | None = Field(default=None, max_length=255)


class SubmissionCreateRequest(BaseModel):
    summary: Annotated[str, Field(min_length=1)]
    payload: dict = Field(default_factory=dict)
    on_behalf_of: uuid.UUID | None = None
    spec_revision_id: uuid.UUID | None = None


class ReviewCreateRequest(BaseModel):
    submission_id: uuid.UUID
    verdict: ReviewVerdict
    comment: str | None = Field(default=None, max_length=20000)


class ReviewResolveRequest(BaseModel):
    comment: Annotated[str, Field(min_length=1, max_length=20000)]


class ApprovalCreateRequest(BaseModel):
    kind: Literal["risk", "review", "merge"]
    decision: Literal["approve", "reject"]
    comment: str | None = Field(default=None, max_length=20000)


class ResultAcceptanceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    expected_version: int = Field(ge=1)
    submission_id: uuid.UUID
    review_id: uuid.UUID | None = None
    reason: str = Field(min_length=1, max_length=4000)
    limitations: str | None = Field(default=None, max_length=4000)


class EvidenceCreateRequest(BaseModel):
    kind: Annotated[str, Field(min_length=1, max_length=64)]
    uri_or_text: Annotated[str, Field(min_length=1)]
    hash: str | None = Field(default=None, max_length=128)
    submission_id: uuid.UUID | None = None
    criterion: Annotated[str, Field(min_length=1, max_length=200)] | None = None
    status: Literal["passed", "failed", "not_run"] = "not_run"
    source_kind: Annotated[str, Field(min_length=1, max_length=32)] = "manual"
    source_ref: str | None = Field(default=None, max_length=1024)


class EvidenceResolveRequest(BaseModel):
    status: Literal["passed", "failed", "not_run"]
    reason: Annotated[str, Field(min_length=1, max_length=2000)]


# --- Collaboration (ТЗ-02 C1) --------------------------------------------
ProposalDecision = Literal["accept", "reject"]
StopScope = Literal["installation", "project", "participant"]


class DiscussionCreateRequest(BaseModel):
    title: Annotated[str, Field(min_length=1, max_length=300)]
    task_id: uuid.UUID | None = None


class DiscussionPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=1)
    title: Annotated[str, Field(min_length=1, max_length=300)] | None = None
    archived: bool | None = None


class DiscussionArchiveRequest(BaseModel):
    expected_version: int = Field(ge=1)


class MessageCreateRequest(BaseModel):
    expected_version: int = Field(ge=1)
    body: Annotated[str, Field(min_length=1)]


class MessagePatchRequest(BaseModel):
    expected_revision: int = Field(ge=1)
    body: Annotated[str, Field(min_length=1)]


class MessageModerateRequest(BaseModel):
    reason: Annotated[str, Field(min_length=1, max_length=2000)]
    hidden: bool = True


class ProposalCreateRequest(BaseModel):
    title: Annotated[str, Field(min_length=1, max_length=300)]
    body: Annotated[str, Field(min_length=1)]
    message_id: uuid.UUID | None = None


class DecisionCreateRequest(BaseModel):
    document_digest: str | None = None
    decision: ProposalDecision
    rationale: Annotated[str, Field(min_length=1, max_length=20000)]
    # KNOW-04.2 §5.3: accepted only in the v2 flow; the v1 body ignores it.
    confirm_closed_sources: bool = False


class ProposalStateRequest(BaseModel):
    rationale: Annotated[str, Field(min_length=1, max_length=20000)]


class VoteCreateRequest(BaseModel):
    weight: int = Field(default=1, ge=1)


class StopRequest(BaseModel):
    scope: StopScope
    id: uuid.UUID | None = None
    reason: Annotated[str, Field(min_length=1, max_length=2000)]


class ResumeRequest(BaseModel):
    scope: StopScope
    id: uuid.UUID | None = None


# --- Model Gateway (ТЗ-03 stage 1) --------------------------------------
ProviderKind = Literal["openai_compatible", "openai_responses", "anthropic_messages"]
RunPurpose = Literal["chat", "proposal", "summary", "review"]


class PlanSetup(BaseModel):
    model_config = ConfigDict(extra="forbid")
    participant_id: uuid.UUID
    model_id: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,128}$")
    consent: Literal[True]


class ModelProviderCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=200)]
    kind: ProviderKind = "openai_compatible"
    base_url: Annotated[str, Field(min_length=1, max_length=500)]
    api_key: Annotated[str | None, Field(default=None, max_length=4096)] = None
    timeout_seconds: int = Field(default=30, ge=1, le=600)
    max_output_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")
    allow_unknown_cost: bool = False
    unknown_cost_reserve: float = Field(default=0, ge=0)


class ModelProviderPatchRequest(BaseModel):
    switch_to_key: bool = False
    kind: ProviderKind | None = None
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=200)] | None = None
    base_url: Annotated[str, Field(min_length=1, max_length=500)] | None = None
    api_key: Annotated[str | None, Field(default=None, max_length=4096)] = None
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)
    max_output_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")
    is_enabled: bool | None = None
    allow_unknown_cost: bool | None = None
    unknown_cost_reserve: float | None = Field(default=None, ge=0)


class ModelProviderTestRequest(BaseModel):
    """The connection check takes no input: the saved provider is checked as is."""

    model_config = ConfigDict(extra="forbid")


class ModelProviderDraftTestRequest(BaseModel):
    """Connection test against the current (unsaved) form values.

    ``api_key`` semantics: when the field is present in the request the draft
    key is used verbatim (empty string/null means "no key"); when it is absent
    and ``provider_id`` points at an existing provider, that provider's stored
    encrypted key is used instead.
    """

    model_config = ConfigDict(extra="forbid")

    base_url: Annotated[str, Field(min_length=1, max_length=500)]
    api_key: Annotated[str | None, Field(default=None, max_length=4096)] = None
    timeout_seconds: int = Field(default=30, ge=1, le=600)
    kind: ProviderKind | None = None
    provider_id: uuid.UUID | None = None


class ModelConfigCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider_id: uuid.UUID
    model_id: Annotated[str, Field(min_length=1, max_length=255)]
    display_name: Annotated[str, Field(min_length=1, max_length=200)]
    capabilities: dict = Field(default_factory=dict)
    context_window: int = Field(default=8192, ge=1, le=2000000)
    context_window_declared: int | None = Field(default=None, ge=1, le=2000000)
    max_output_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")
    is_default: bool = False
    cost_input_per_1k: float | None = Field(default=None, ge=0)
    cost_output_per_1k: float | None = Field(default=None, ge=0)
    currency: Annotated[str, Field(min_length=3, max_length=3)] = "USD"


class ModelConfigPatchRequest(BaseModel):
    """Partial update; an explicit ``null`` clears a declared or output limit."""

    model_config = ConfigDict(extra="forbid")

    display_name: Annotated[str, Field(min_length=1, max_length=200)] | None = None
    capabilities: dict | None = None
    context_window: int | None = Field(default=None, ge=1, le=2000000)
    context_window_declared: int | None = Field(default=None, ge=1, le=2000000)
    max_output_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")
    is_default: bool | None = None
    is_enabled: bool | None = None
    cost_input_per_1k: float | None = Field(default=None, ge=0)
    cost_output_per_1k: float | None = Field(default=None, ge=0)
    currency: Annotated[str, Field(min_length=3, max_length=3)] | None = None


class ModelConfigCheckRequest(BaseModel):
    """A model check sends nothing: the saved configuration is checked as it is."""

    model_config = ConfigDict(extra="forbid")


ColleagueKind = Literal["internal", "external"]


class ColleagueCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=200)]
    handle: Handle
    # System status only: the single system secretary seat. Regular colleagues
    # are created without it; working roles are assigned inside projects.
    is_system_secretary: bool = False
    portrait_path: Annotated[str | None, Field(default=None, max_length=500)] = None
    # ADR-057: ``internal`` requires a persona and an AppTrek model config;
    # ``external`` works through an external harness and takes neither.
    kind: ColleagueKind = "internal"
    persona_text: Annotated[str | None, Field(min_length=1)] = None
    model_config_id: uuid.UUID | None = None
    temperature: float = Field(default=0.7, ge=0, le=2)
    max_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")
    # DOG-01: informational external fields (external colleagues only).
    external_model: Annotated[str | None, Field(default=None, max_length=200)] = None
    external_harness: Annotated[str | None, Field(default=None, max_length=200)] = None


class ColleaguePatchRequest(BaseModel):
    """Authorized colleague edit (ADR-057 + DOG-01).

    Kind change follows ADR-057; name, handle, avatar and external info are
    the regular editing controls. Identity, revisions and links persist.
    Unset fields are left untouched; ``portrait_path``, ``external_model``
    and ``external_harness`` accept an explicit ``null`` to clear the value.
    """

    model_config = ConfigDict(extra="forbid")

    kind: ColleagueKind | None = None
    model_config_id: uuid.UUID | None = None
    persona_text: Annotated[str | None, Field(min_length=1)] = None
    name: Annotated[str | None, Field(min_length=1, max_length=200)] = None
    handle: Handle | None = None
    portrait_path: Annotated[str | None, Field(default=None, max_length=500)] = None
    external_model: Annotated[str | None, Field(default=None, max_length=200)] = None
    external_harness: Annotated[str | None, Field(default=None, max_length=200)] = None


class ColleagueRevisionCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    persona_text: Annotated[str, Field(min_length=1)]
    model_config_id: uuid.UUID | None = None
    temperature: float = Field(default=0.7, ge=0, le=2)
    max_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")


class CompleteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    purpose: RunPurpose = "chat"
    messages: Annotated[list[dict], Field(min_length=1)]
    project_id: uuid.UUID | None = None
    model_config_id: uuid.UUID | None = None
    temperature: float | None = Field(default=None, ge=0, le=2)
    max_tokens: None = Field(default=None, description="Automatic output only. Omit or send null.")


class BudgetUpsertRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    limit_amount: float = Field(ge=0)
    currency: Annotated[str, Field(min_length=3, max_length=3)] = "USD"


# --- Documents & colleague runtime (ТЗ-03 stage 2) ---------------------
class DocumentImportItem(BaseModel):
    """One draft document inside an explicit import batch.

    ``source_path`` must point at a Markdown file inside the configured import
    roots; ``sha256`` is optional and, when supplied, must match the file bytes.
    """

    model_config = ConfigDict(extra="forbid")

    key: Annotated[str, Field(min_length=1, max_length=255)]
    title: Annotated[str | None, Field(default=None, max_length=500)] = None
    dependency_keys: Annotated[
        list[Annotated[str, Field(min_length=1, max_length=255)]],
        Field(default_factory=list, max_length=500),
    ]
    source_path: Annotated[str, Field(min_length=1, max_length=1000)]
    sha256: Annotated[
        str | None,
        StringConstraints(pattern=r"^[0-9a-fA-F]{64}$"),
    ] = None


class DocumentImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Annotated[str | None, Field(default=None, max_length=200)] = None
    kind: Literal["repository", "draft_tz"] = "repository"
    import_batch: Annotated[
        str | None, Field(default=None, max_length=200)
    ] = None
    # When present, an explicit batch replaces the directory scan. Existing
    # clients sending only ``source`` keep the previous repository import.
    documents: Annotated[
        list[DocumentImportItem],
        Field(default_factory=list, max_length=500),
    ]


class DocumentUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: Annotated[str, Field(min_length=1, max_length=255)]
    title: Annotated[str, Field(min_length=1, max_length=500)]
    content: str
    # KNOW-01 catalog fields; omitted values keep the defaults.
    category: Literal["main", "concept", "decision", "reference"] = "main"
    summary: Annotated[str | None, Field(max_length=2000)] = None
    tags: Annotated[
        list[Annotated[str, Field(min_length=1, max_length=100)]],
        Field(max_length=50),
    ] = []
    # KNOW-01.2: mandatory when the document already exists, so a re-upload
    # proves it saw the current state before overwriting anything.
    expected_row_version: Annotated[int | None, Field(ge=1)] = None


class DocumentStatusRequest(BaseModel):
    """KNOW-01.1: approve/archive must confirm the seen state version."""

    model_config = ConfigDict(extra="forbid")

    expected_row_version: Annotated[int, Field(ge=1)]


class DocumentUpdateRequest(BaseModel):
    """KNOW-01 catalog edit; every field is optional and unchanged if omitted.

    An explicit null is only meaningful for ``summary`` (clears it); the
    service rejects nulls for the other fields. ``content`` edits append a
    revision. ``expected_row_version`` is mandatory (KNOW-01.1, KNOW-01.2):
    the write is rejected when the caller's view of the state version is
    stale, for metadata and content alike.
    """

    model_config = ConfigDict(extra="forbid")

    title: Annotated[str | None, Field(min_length=1, max_length=500)] = None
    summary: Annotated[str | None, Field(max_length=2000)] = None
    category: Literal["main", "concept", "decision", "reference"] | None = None
    tags: Annotated[
        list[Annotated[str, Field(min_length=1, max_length=100)]],
        Field(max_length=50),
    ] | None = None
    links: Annotated[list[uuid.UUID], Field(max_length=200)] | None = None
    content: str | None = None
    expected_row_version: Annotated[int, Field(ge=1)]


class DocumentRestoreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_row_version: Annotated[int, Field(ge=1)]


# --- Verified GitHub adapter (ТЗ-03 stage 3) ---------------------------


class RepositoryUpsertRequest(BaseModel):
    replace_token: bool = False
    model_config = ConfigDict(extra="forbid")

    owner: Annotated[str, Field(min_length=1, max_length=255)]
    name: Annotated[str, Field(min_length=1, max_length=255)]
    base_branch: Annotated[str, Field(min_length=1, max_length=255)] = "main"
    # None leaves the stored token untouched, "" clears it, any other value is
    # encrypted and replaces it.
    token: Annotated[str | None, Field(max_length=2048)] = None
    api_base_url: Annotated[str | None, Field(max_length=500)] = None
    is_enabled: bool = True


class GitVerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sha: Annotated[str | None, Field(default=None, max_length=64)] = None
    branch: Annotated[str | None, Field(default=None, max_length=255)] = None
    base_branch: Annotated[str | None, Field(default=None, max_length=255)] = (
        None
    )


class PublicationCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    merged_sha: Annotated[str, Field(min_length=1, max_length=64)]
    branch: Annotated[str | None, Field(default=None, max_length=255)] = None
    manual: bool = False
    # When true, an as-yet-unobserved merge is stored as a pending publication
    # and the worker reconciles it; default false keeps the strict 409 path.
    await_merge: bool = False
    reason: Annotated[str | None, Field(default=None, max_length=2000)] = None
    # Optional pull request whose head must match the reviewed commit.
    pr_number: Annotated[int | None, Field(default=None, ge=1)] = None

    @model_validator(mode="after")
    def _manual_requires_reason(self) -> "PublicationCreateRequest":
        if self.manual and (self.reason is None or len(self.reason.strip()) < 10):
            raise ValueError(
                "manual publication requires a reason of at least 10 characters"
            )
        return self


class PublicationRecheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: Annotated[str, Field(min_length=10, max_length=2000)]
