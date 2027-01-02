export interface Participant {
  id: string;
  handle: string;
  kind: string;
  display_name: string;
  archived: boolean;
  created_at?: string | null;
  /** Явная связь 1:1 с карточкой ИИ-коллеги; у человека — null. */
  colleague_id?: string | null;
}

export interface Membership {
  scope_kind: string;
  scope_id: string | null;
  role: string;
}

export interface MeResponse {
  session_id?: string | null;
  participant: Participant;
  auth: string;
  csrf_token?: string | null;
  totp_enabled: boolean;
  memberships: Membership[];
}

export interface BootstrapRequest {
  email: string;
  password: string;
  handle: string;
  display_name: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginTotpRequest {
  challenge_id: string;
  code: string;
}

export type LoginResult =
  | { totp_required: true; challenge_id: string }
  | { totp_required: false; csrf_token: string; participant: Participant };

export type LoginSuccess = Extract<LoginResult, { totp_required: false }>;

export interface ManagementChannel {
  base_revision_id?: string | null;
  progress_version?: number;
  id: string | null;
  lead_version: number;
  owner: boolean;
  is_lead: boolean;
  lead_id: string | null;
  active: boolean;
  messages: { id: string; author_name: string | null; author_participant_id: string; body: string }[];
  before: number | null;
  turn: {
    id: string; generation: string | null;
    status: 'queued' | 'running' | 'waiting_for_lead' | 'blocked' | 'completed';
    reason: string | null; can_resume: boolean;
    usage: { prompt_tokens: number | null; completion_tokens: number | null;
      cost_amount: string | null; currency: string; cost_unknown: boolean } | null;
  } | null;
  consultation?: ManagementConsultation | null;
}

export type StrategyTarget = 'lead' | 'advisor';

export interface StrategyParticipant {
  target: StrategyTarget;
  participant_id: string | null;
  name: string | null;
  kind?: string | null;
  available: boolean;
  reason: string | null;
}

export interface StrategyMessage {
  id: string;
  author_participant_id: string;
  author_name: string | null;
  author_role: 'owner' | 'lead' | 'advisor' | 'member';
  body: string;
  created_at: string | null;
  meta?: Record<string, unknown>;
}

export interface StrategyTurn {
  id: string;
  target: StrategyTarget;
  generation: string | null;
  status: 'queued' | 'running' | 'waiting_for_lead' | 'blocked' | 'completed';
  reason: string | null;
  can_resume: boolean;
  usage: NonNullable<ManagementChannel['turn']>['usage'];
}

export interface StrategyChannel {
  id: string | null;
  owner: boolean;
  active: boolean;
  lead_version: number;
  advisor_version: number;
  lead_id: string | null;
  advisor_id: string | null;
  participants: { lead: StrategyParticipant; advisor: StrategyParticipant };
  messages: StrategyMessage[];
  before: number | null;
  turns: StrategyTurn[];
  proposals?: ManagementProposal[];
  origin?: { discussion_id: string; message_id: string; message_revision: number; proposal_id: string } | null;
}

export interface ManagementProposal {
  id: string;
  message_id: string;
  source_message_id: string;
  digest: string;
  status: 'open' | 'accepted' | 'rejected';
  payload: { kind: 'draft_spec'; body: string; criteria: SpecCriterion[] | null } | {
    kind: 'assign_executor'; participant_id: string; participant_name: string; reason: string; spec_revision_id: string;
  } | {
    kind: 'assign_reviewer'; submission_id: string; participant_id: string; participant_name: string; reason: string;
  } | {
    kind: 'assess_result'; submission_id: string; recommendation: 'review' | 'revise' | 'clarify' | 'accept' | 'escalate';
    findings: { criterion: string; status: 'confirmed' | 'unfulfilled' | 'unverified' | 'contradiction' | 'new_requirement'; basis: string }[];
  } | {
    kind: 'request_revision'; submission_id: string; review_id: string; reason: string; findings: RevisionFinding[];
  } | {
    kind: 'create_tasks';
    directions: { ref: string; code: string; name: string; description?: string | null }[];
    tasks: {
      ref: string; title: string; description: string; goal: string; reason: string;
      risk: RiskLevel; direction_ref: string | null; parent_ref: string | null; depends_on: string[];
    }[];
  };
  result: { task_ids?: string[]; direction_ids?: string[]; task_id?: string; spec_revision_id?: string; assignment_id?: string } | null;
}

export interface RevisionFinding {
  criterion: string;
  basis: string;
  expected: string;
  verification: string;
}

/**
 * KNOW-04: постоянный канал Даши (системного секретаря) проекта — одно
 * обсуждение kind='secretary'. Читают владелец и лид, пишет владелец.
 */
export type SecretaryTarget = 'owner' | 'lead' | 'secretary';

export interface SecretaryParticipant {
  target: SecretaryTarget;
  participant_id: string | null;
  name: string | null;
  kind: string | null;
  available: boolean;
  reason: string | null;
}

export interface SecretaryMessage {
  id: string;
  discussion_id: string;
  number: number;
  author_participant_id: string;
  author_name: string | null;
  body: string;
  created_at: string | null;
  meta?: Record<string, unknown> | null;
}

/**
 * KNOW-04.2 (§8): учёт использования хода секретаря. Идентификатор и часть
 * полей приходят не во всех ответах — они необязательны.
 */
export interface SecretaryUsage {
  id?: string;
  calls?: number;
  status?: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_amount: string | null;
  currency: string | null;
  cost_unknown: boolean;
  latency_ms?: number | null;
  error_code?: string | null;
}

export interface SecretaryTurn {
  id: string;
  target: 'secretary';
  generation: string | null;
  status: 'queued' | 'running' | 'blocked' | 'completed';
  reason: string | null;
  can_resume: boolean;
  /** KNOW-04.2: остановка запрошена, ход ещё активен, пока не зафиксируется сервером. */
  stop_requested: boolean;
  /** KNOW-04.2: сколько предложений по знаниям создано завершённым ходом. */
  proposals_created: number;
  usage: SecretaryUsage | null;
}

export interface SecretaryChannel {
  id: string;
  kind: 'secretary';
  title: string;
  owner: boolean;
  is_lead: boolean;
  active: boolean;
  lead_version: number;
  lead_id: string | null;
  participants: {
    owner: SecretaryParticipant;
    lead: SecretaryParticipant;
    secretary: SecretaryParticipant;
  };
  messages: SecretaryMessage[];
  before: number | null;
  turns: SecretaryTurn[];
}

export interface PlanStage {
  stage_id: string;
  order: number;
  goal: string;
  outcomes: string[];
  exit_criteria: string[];
  detail: 'outline' | 'detailed';
}

export interface PlanVersion {
  id: string;
  number: number;
  status: string;
  digest: string;
  consultation_id?: string;
  opinion?: unknown;
  dispositions?: unknown;
  content: { strategy: string; reason: string; stages: PlanStage[] };
  changes: { added: string[]; removed: string[]; changed: string[] };
  decision: { outcome: string; reason: string; actor_id: string } | null;
}

export interface PlanState {
  active: PlanVersion | null;
  history: PlanVersion[];
  before: number | null;
  progress_version: number;
  current_stage_id: string | null;
  completed: Record<string, Record<string, string>>;
  window: Record<string, string>;
  owner?: boolean;
  stage_work?: { stage_id: string; task_id: string; title: string; number: number;
    state: string; archived: boolean; blocked_by: string[] }[];
}

export interface TaskBatch {
  id: string;
  revision_id: string;
  state: string;
  owner?: boolean;
  digest: string | null;
  error: string | null;
  input?: object;
  response_schema?: object;
  proposal: {
    items: { ref: string; title: string; op: string; task_ref: string | null; stage_ref: string;
      requirements: string[]; expected_results: string[];
      criteria: { key: string; title: string; required: boolean }[]; depends_on: string[];
      direction_ref?: string | null; parent_ref?: string | null; continuation_of?: string | null }[];
    directions?: { ref: string; code: string; name: string; description?: string | null; origin_task_ref?: string | null }[];
    conflicts: Record<string, { reason: string; matches: string[]; task_matches: string[] }>;
  } | null;
  result: { created?: number; items?: { ref: string; task_id: string; operation: string }[] } | null;
}

export interface ManagementConsultation {
  id: string;
  state: 'drafting' | 'awaiting_opinion' | 'awaiting_initiator' | 'awaiting_reply' | 'awaiting_final' | 'proposed' | 'blocked' | 'cancelled';
  expected_actor_id: string | null;
  clarification_count: number;
  draft: unknown;
  opinion: unknown;
  clarification: unknown;
  reply: unknown;
  proposal: unknown;
  proposal_hash: string | null;
  error: string | null;
  response_schema: unknown;
  steps?: { id: string; step: string; status: string; actor_id: string | null;
    created_at: string; usage: NonNullable<ManagementChannel["turn"]>["usage"] }[];
}

export interface ConsultationInput {
  id: string;
  state: 'awaiting_opinion' | 'awaiting_reply';
  step: 'opinion' | 'reply';
  input: unknown;
  source_refs: string[];
  response_schema: unknown;
}

export interface ManagementSettings {
  advisor_id: string | null;
  advisor_version: number;
  lead_version: number;
  policy_version: number;
  mode: 'a1' | 'a2' | 'a3';
}

export interface ManagementState extends ManagementSettings {
  lead_id: string | null;
  effective_autonomy: 'a0' | ManagementSettings['mode'];
  can_configure: boolean;
  blockers: string[];
}

export interface Project {
  management?: ManagementState;
  lead_id?: string | null;
  lead_version?: number;
  lead_candidates?: {id:string;name:string;kind:string;handle:string;eligible:boolean}[];
  id: string;
  slug: string;
  name: string;
  description: string | null;
  owner_participant_id: string | null;
  status: string;
  version: number;
  archived: boolean;
  created_at: string | null;
  updated_at: string | null;
  role?: string;
}

export interface ProjectCreateRequest {
  lead_id?: string;
  name: string;
  slug: string;
  description?: string | null;
}

export type TaskState = 'idea' | 'planned' | 'in_progress' | 'in_review' | 'done';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type AutonomyLevel = 'a0' | 'a1' | 'a2' | 'a3';
export type FormalityLevel = 'l0' | 'l1' | 'l2';
export type TaskCommand =
  | 'plan'
  | 'start'
  | 'submit_review'
  | 'approve'
  | 'request_changes'
  | 'reopen'
  | 'archive';

export type FunctionName = 'manager' | 'architect' | 'coder' | 'reviewer';

export type MatrixMember = {
  role: 'owner' | 'admin' | 'member' | 'viewer';
  functions: FunctionName[];
};

export interface ProjectTeamUpdate {
  expected: Record<string, MatrixMember>;
  members: Record<string, MatrixMember>;
  lead_id: string | null;
  advisor_id: string | null;
  lead_version: number;
  advisor_version: number;
  policy_version: number;
}
export type Staffing = Partial<Record<FunctionName, string | null>>;
export type Priority = 'low' | 'normal' | 'high' | 'blocker';
export interface StaffingFields {
  complexity?: number;
  priority?: Priority;
  acceptance_criteria?: string | null;
  team?: Staffing | null;
}

export interface Task extends StaffingFields {
  spec_state?: 'empty' | 'draft' | 'discussing' | 'returned' | 'approved' | null;
  working_spec_revision_id?: string | null;
  approved_spec_revision_id?: string | null;
  team_revision?: number;
  direction_id?: string | null;
  parent_task_id?: string | null;
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string | null;
  state: TaskState;
  risk: RiskLevel;
  autonomy: AutonomyLevel;
  formality: FormalityLevel;
  assignee_participant_id: string | null;
  version: number;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  done_at: string | null;
  archived_at: string | null;
  archived: boolean;
}

export interface TaskCreateRequest extends StaffingFields {
  spec_workflow?: boolean;
  direction_id?: string | null;
  parent_task_id?: string | null;
  linked_task_id?: string;
  link_kind?: 'related' | 'continuation';
  title: string;
  description?: string | null;
  risk: RiskLevel;
  autonomy: AutonomyLevel;
  formality: FormalityLevel;
}

export type DirectionState = 'active' | 'paused' | 'archived';
export type TaskLinkKind = 'related' | 'continuation' | 'dependency';

export interface WorkCounts {
  total: number;
  done: number;
  in_progress: number;
  blocked: number;
}

export interface Direction extends WorkCounts {
  id: string;
  code: string;
  name: string;
  description: string | null;
  state: DirectionState;
  origin_task_id: string | null;
  version: number;
}

export interface TaskStructureRow {
  id: string;
  number: number;
  title: string;
  state: TaskState;
  archived: boolean;
  priority: Priority;
  assignee_participant_id: string | null;
  direction_id: string | null;
  parent_task_id: string | null;
  blocked: boolean;
  dependencies: string[];
  dependents: string[];
  links: { kind: Exclude<TaskLinkKind, 'dependency'>; task_id: string; incoming: boolean }[];
  stages: { id: string; title: string }[];
}

export interface ProjectTaskStructure {
  directions: Direction[];
  unassigned: WorkCounts;
  tasks: TaskStructureRow[];
  plan: { total: number; completed: number } | null;
}

export interface TaskPlacement {
  direction_id: string | null;
  parent_task_id: string | null;
  move_subtree?: boolean;
}

export interface DirectionInput {
  code: string;
  name: string;
  description: string | null;
  origin_task_id?: string;
}

export interface ProjectActivity {
  id: string;
  kind: string;
  at: string;
  actor: string | null;
  task_id?: string;
  direction_id?: string;
}

// --- PRJ-01.6: идеи проекта ------------------------------------------------

export type IdeaStatus =
  | 'new'
  | 'discussing'
  | 'matured'
  | 'accepted'
  | 'deferred'
  | 'rejected';

export interface Idea {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string | null;
  category: string | null;
  status: IdeaStatus;
  author_id: string;
  author_name?: string | null;
  linked_task_id: string | null;
  decision_note: string | null;
  decided_by: string | null;
  decided_by_name?: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  messages_count?: number;
}

export interface IdeaMessage {
  id: string;
  idea_id: string;
  author_id: string;
  author_name?: string | null;
  body: string;
  created_at: string;
}

export interface IdeaDecision {
  id: string;
  idea_id: string;
  status: Exclude<IdeaStatus, 'new'>;
  note: string | null;
  linked_task_id: string | null;
  decided_by: string;
  decided_by_name?: string | null;
  decided_at: string;
}

export interface IdeaDetail {
  idea: Idea;
  messages: IdeaMessage[];
  decisions: IdeaDecision[];
}

export interface IdeaCreateInput {
  title: string;
  description?: string | null;
  category?: string | null;
}

export interface IdeaDecisionInput {
  expected_version: number;
  status: Exclude<IdeaStatus, 'new'>;
  note?: string | null;
  linked_task_id?: string | null;
}


export interface TaskExecution {
  state: 'unassigned' | 'assigned' | 'awaiting_claim' | 'received' | 'running' |
    'blocked' | 'submitted' | 'reviewing' | 'changes_requested' | 'accepted';
  assignment_id: string | null;
  blockers: { id: string; reason: string }[];
  blocked_by: string[];
  claimed_at: string | null;
  runs: { id: string; kind: string; started_at: string; finished_at: string | null; outcome: string | null }[];
}

export interface AssignmentPackage {
  markdown: string;
  task_version: number;
  assignment_id: string;
  spec_revision_id: string;
}

export interface TaskCommandRequest {
  command: TaskCommand;
  expected_version: number;
  assignee_participant_id?: string | null;
  reason?: string | null;
}

export interface SpecCriterion {
  key: string;
  title: string;
  required: boolean;
  evidence_kind: string;
}

export interface SpecRevision {
  source?: 'manual' | 'manager';
  id: string;
  task_id: string;
  number: number;
  body: string;
  /** Критерии приёмки из редакции ТЗ; отдаёт сервер (может быть null). */
  criteria?: SpecCriterion[] | null;
  created_by: string;
  created_at: string | null;
}

export interface SpecRevisionCreateRequest {
  use_spec_workflow?: boolean;
  criteria?: SpecCriterion[];
  body: string;
  expected_version: number;
}

export interface TaskEvent {
  spec_revision_id?: string | null;
  id: string;
  task_id: string;
  from_state: TaskState | null;
  to_state: TaskState;
  command: string;
  actor_participant_id: string;
  at: string | null;
  reason: string | null;
  version_before: number;
  version_after: number;
}

export const TASK_STATES: TaskState[] = [
  'idea',
  'planned',
  'in_progress',
  'in_review',
  'done',
];

export interface Discussion {
  id: string;
  project_id: string;
  task_id: string | null;
  title: string;
  version: number;
  created_by: string;
  created_at: string | null;
  archived_at: string | null;
  archived: boolean;
}

export interface DiscussionCreateRequest {
  title: string;
  task_id?: string | null;
}

export interface DiscussionPatchRequest {
  expected_version: number;
  title?: string;
  archived?: boolean;
}

export interface Message {
  id: string;
  discussion_id: string;
  number: number;
  author_participant_id: string;
  body: string;
  current_revision: number;
  meta?: Record<string, unknown> | null;
  created_at: string | null;
}

export interface MessageCreateRequest {
  expected_version: number;
  body: string;
}

export interface MessagePatchRequest {
  expected_revision: number;
  body: string;
}

export interface MessageRevision {
  id: string;
  message_id: string;
  number: number;
  body: string;
  edited_by: string;
  created_at: string | null;
}

export type ProposalStatus = 'open' | 'accepted' | 'rejected' | 'deferred';
export type ProposalDecision = 'accept' | 'reject';

export interface Proposal {
  document_change?: {key:string;digest:string;base:string|null};
  id: string;
  discussion_id: string;
  message_id: string | null;
  title: string;
  body: string;
  status: ProposalStatus;
  created_by: string;
  created_at: string | null;
  decided_at: string | null;
}

export interface ProposalCreateRequest {
  title: string;
  body: string;
  message_id?: string | null;
}

export interface ProposalDecisionRequest {
  document_digest?:string;
  decision: ProposalDecision;
  rationale: string;
}

/**
 * KNOW-04 (этап 2): предмет предложения Даши v2 (Proposal.document_change с
 * v=2)._digest накрывает согласуемый предмет целиком; appliable===false
 * (git-import) — принятие запрещено на бэкенде (422 git_import_read_only).
 */
export type KnowledgeProposalAction =
  | 'create_document'
  | 'update_content'
  | 'update_metadata'
  | 'add_links';

/** Источник в ответе API: resolve_for_view — недоступному остаётся только тип и id_tail. */
export interface KnowledgeProposalSource {
  type: string;
  accessible: boolean;
  label?: string;
  id_tail?: string;
  key?: string;
  task_id?: string;
  spec_revision_id?: string;
  message_id?: string;
  discussion_id?: string;
  submission_id?: string;
  approval_id?: string;
}

export interface KnowledgeProposalChange {
  v: 2;
  action: KnowledgeProposalAction;
  project: string;
  target: {
    key: string;
    document_id: string | null;
    base_revision_id: string | null;
    expected_row_version: number | null;
  };
  title: string | null;
  content?: string | null;
  metadata: {
    category?: DocumentCategory;
    summary?: string | null;
    tags?: string[];
  } | null;
  links: string[];
  rationale: string;
  /** В ответе API — resolve_for_view (label/accessible), не сырые ссылки. */
  sources: KnowledgeProposalSource[];
  digest: string;
  version: number;
  appliable?: boolean;
}

export interface KnowledgeProposal {
  id: string;
  discussion_id: string;
  message_id: string | null;
  title: string;
  body: string;
  document_change?: Record<string, unknown>;
  knowledge: KnowledgeProposalChange;
  status: ProposalStatus;
  created_by: string;
  created_at: string | null;
  decided_at: string | null;
}

/** GET /proposals/{id}: список + согласуемый текст и состояние целевого документа. */
export interface KnowledgeProposalDetail extends KnowledgeProposal {
  content: string | null;
  /** KNOW-04.2: предложение опирается на закрытые источники — нужно подтверждение. */
  closed_sources?: boolean;
  target_document: {
    document_id: string;
    key: string;
    title: string;
    row_version: number;
    latest_revision_id: string | null;
  } | null;
  base_revision: { id: string; number: number; content: string } | null;
}

export interface KnowledgeProposalDecisionRequest {
  decision: ProposalDecision;
  rationale: string;
  document_digest?: string | null;
  /** KNOW-04.2: явное подтверждение публикации закрытых сведений (только accept). */
  confirm_closed_sources?: boolean;
}

export interface ProposalStateRequest {
  rationale: string;
}

export interface Decision {
  id: string;
  proposal_id: string;
  decision: ProposalDecision;
  rationale: string;
  decided_by: string;
  created_at: string | null;
}

export interface Vote {
  id: string;
  task_id: string;
  participant_id: string;
  participant_handle: string;
  weight: number;
  created_at: string | null;
}

export interface VoteList {
  votes: Vote[];
  total_weight: number;
}

export interface VoteResult {
  vote: Vote;
  created: boolean;
}

export interface Submission {
  reviews?: Review[];
  acceptance?: Approval[];
  assigned_reviewer_id?: string | null;
  rework?: RevisionFinding[] | null;
  team_revision?: number;
  repository_snapshot?: (RepositoryIdentity & { base_sha: string }) | null;
  executor_participant_id?: string | null;
  on_behalf_of?: string | null;
  evidence?: Array<Evidence & {
    submission_id: string;
    criterion: string | null;
    status: 'passed' | 'failed' | 'not_run';
    source_kind: string;
    verified_by_server: boolean;
    supersedes_id: string | null;
  }>;
  id: string;
  task_id: string;
  run_id: string;
  spec_revision_id: string;
  summary: string;
  payload: Record<string, unknown>;
  created_by: string;
  created_at: string | null;
}

export interface SubmissionCreateRequest {
  spec_revision_id?: string;
  summary: string;
  on_behalf_of?: string;
  payload?: Record<string, unknown>;
}

export type ReviewVerdict = 'approve' | 'request_changes' | 'reject';

export interface Review {
  id: string;
  submission_id: string;
  reviewer_participant_id: string;
  verdict: ReviewVerdict;
  comment: string | null;
  created_at: string | null;
}

export interface ReviewCreateRequest {
  submission_id: string;
  verdict: ReviewVerdict;
  comment?: string | null;
}

export type ApprovalKind = 'risk' | 'review' | 'merge';
export type ApprovalDecision = 'approve' | 'reject';

export interface Approval {
  id: string;
  task_id: string;
  kind: ApprovalKind;
  approver_participant_id: string;
  decision: ApprovalDecision;
  comment: string | null;
  created_at: string | null;
  invalidated_at: string | null;
  subject_snapshot?: { limitations?: string | null } | null;
}

export interface ResultAcceptanceRequest {
  expected_version: number;
  submission_id: string;
  review_id: string;
  reason: string;
  limitations?: string;
}

export interface ApprovalCreateRequest {
  kind: ApprovalKind;
  decision: ApprovalDecision;
  comment?: string | null;
}

export interface Evidence {
  id: string;
  task_id: string;
  kind: string;
  uri_or_text: string;
  hash: string | null;
  created_by: string;
  created_at: string | null;
}

export interface EvidenceCreateRequest {
  submission_id?: string;
  criterion?: string;
  status?: 'passed' | 'failed' | 'not_run';
  kind: string;
  uri_or_text: string;
  hash?: string | null;
}

export interface PolicyDecision {
  decision: 'allow' | 'ask' | 'deny';
  reason_code: string | null;
  reasons: unknown[];
  action?: string;
  state?: TaskState;
}

export interface ProjectMember {
  model?: { name: string; source: 'configured' | 'declared' } | null;
  functions?: FunctionName[];
  participant_id: string;
  scope_kind: string;
  scope_id: string | null;
  role: string;
  archived: boolean;
  created_at: string | null;
}

export interface Invitation {
  id: string;
  token: string;
  email: string;
  project_id: string | null;
  role: string;
  expires_at: string;
}

export interface InvitationCreateRequest {
  email: string;
  project_id?: string | null;
  role: string;
}

export interface InvitationAcceptRequest {
  email: string;
  password: string;
  handle?: string;
  display_name?: string;
  token?: string;
}

export interface InvitationAcceptTotpRequest {
  challenge_id: string;
  code: string;
  token?: string;
}

export type InvitationAcceptResult =
  | {
      totp_required: true;
      challenge_id: string;
      deprecated?: boolean;
    }
  | {
      totp_required?: false;
      participant: Participant;
      csrf_token: string;
      role: string;
      deprecated: boolean;
    };

export type InvitationAcceptSuccess = Extract<
  InvitationAcceptResult,
  { participant: Participant }
>;

export interface StopState {
  installation: { stopped: boolean; reason: string | null };
  projects: { id: string; slug: string; reason: string | null }[];
  participants: { id: string; handle: string; reason: string | null }[];
}

export type StopScope = 'installation' | 'project' | 'participant';

export interface StopRequest {
  scope: StopScope;
  id?: string | null;
  reason: string;
}

export interface ResumeRequest {
  scope: StopScope;
  id?: string | null;
}

export interface AppEvent {
  id: number;
  type: string;
  aggregate_type: string;
  aggregate_id: string;
  project_id: string | null;
  payload: Record<string, unknown>;
  created_at: string | null;
}

export type ModelProviderKind = 'openai_compatible' | 'openai_responses' | 'anthropic_messages' | 'chatgpt_plan';
export type ColleagueStatus = 'active' | 'disabled' | 'archived';
export type ModelRunStatus = 'ok' | 'error' | 'timeout' | 'blocked';
export type RunPurpose = 'chat' | 'proposal' | 'summary' | 'review';

export type ModelAuthMethod = 'none' | 'api_key' | 'account';

export interface ModelProvider {
  account_connected?: boolean;
  id: string;
  name: string;
  kind: ModelProviderKind;
  /** Kept for old payloads; the UI reads the supported methods from auth_methods. */
  auth_method?: 'api_key' | 'none' | 'siwc';
  /** Methods this provider supports: ["none","api_key"], ["api_key"] or ["account"]. */
  auth_methods: ModelAuthMethod[];
  /** Total models of the provider (enabled + disabled). */
  models_total: number;
  /** Models that are switched on (active when the provider is on too). */
  models_enabled: number;
  project_id?: string;
  base_url: string;
  has_api_key: boolean;
  masked_api_key: string | null;
  timeout_seconds: number;
  max_output_tokens: number | null;
  is_enabled: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface ModelProviderCreateRequest {
  kind?: Exclude<ModelProviderKind, 'chatgpt_plan'>;
  name: string;
  base_url: string;
  api_key?: string | null;
  timeout_seconds?: number;
  max_output_tokens?: null;
}

export interface ModelProviderTestResult {
  ok: boolean;
  /** How the connection was checked, e.g. "models_list" (no generation). */
  method?: string | null;
  latency_ms: number;
  error_code: string | null;
  error_detail?: string | null;
  /** Number of models the provider catalog returned; null when unknown. */
  models_discovered?: number | null;
  checked_at?: string | null;
  operation_id?: string;
}

export interface ModelProviderRefreshResult {
  ok: boolean;
  latency_ms: number;
  error_code: string | null;
  error_detail?: string | null;
  models_discovered?: number | null;
  created?: number;
  checked_at?: string | null;
}

/** Connection check of unsaved form values; no model is picked or generated. */
export interface ModelProviderDraftTestRequest {
  kind?: Exclude<ModelProviderKind, 'chatgpt_plan'>;
  base_url: string;
  api_key?: string | null;
  timeout_seconds?: number;
  provider_id?: string | null;
}

/** Limits that applied to a saved model check (§8). */
export interface ModelLimits {
  declared: number | null;
  chosen: number;
  system_limit: number | null;
  reserve_floor?: number;
  reserve: number;
  effective_context: number;
  effective_prompt: number;
  limited_by: 'policy' | 'model' | 'declared';
  max_output: {
    model: number | null;
    provider: number | null;
    colleague: number | null;
    effective: number | null;
  };
}

/** Result of a saved model check: one short generation, its outcome and limits. */
export interface ModelConfigCheckResult {
  ok: boolean;
  model_id?: string;
  provider_id?: string;
  config_id?: string;
  checked_at?: string;
  duration_ms?: number;
  error_code: string | null;
  error_detail?: string | null;
  limits?: ModelLimits;
  operation_id?: string;
}

export interface ModelConfig {
  runtime_context?: number | null;
  reported_output?: number | null;
  manual_context?: boolean;
  catalog_present?: boolean | null;
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  capabilities: Record<string, unknown>;
  context_window: number;
  /** Declared maximum context from the provider; null = unknown. */
  context_window_declared?: number | null;
  /** Answer limit of the model; null = the provider limit applies. */
  max_output_tokens?: number | null;
  limits?: ModelLimits;
  is_default: boolean;
  is_enabled: boolean;
  /** Decimal string from the API; null = cost unknown. */
  cost_input_per_1k: string | null;
  cost_output_per_1k: string | null;
  currency: string;
  created_at: string | null;
}

export interface ModelConfigCreateRequest {
  provider_id: string;
  model_id: string;
  display_name: string;
  context_window?: number;
  /** Declared maximum context; null = unknown. */
  context_window_declared?: number | null;
  /** Answer limit of the model; null = the provider limit applies. */
  max_output_tokens?: null;
  capabilities?: Record<string, unknown>;
  is_default?: boolean;
  /** Explicit null clears the stored cost (unknown). */
  cost_input_per_1k?: number | null;
  cost_output_per_1k?: number | null;
  currency?: string;
}

/** PATCH: only the fields present are changed; null explicitly clears a value. */
export type ModelConfigPatchRequest = Partial<ModelConfigCreateRequest> & {
  is_enabled?: boolean;
};

export type ColleagueKind = 'internal' | 'external';

export interface ColleagueRevision {
  id: string;
  colleague_id: string;
  revision_number: number;
  persona_text: string | null;
  model_config_id: string | null;
  temperature: string;
  max_tokens: number | null;
  created_by: string;
  created_at: string | null;
}

export interface Colleague {
  seat_version?: number;
  id: string;
  name: string;
  handle: string;
  portrait_path: string | null;
  /** Системный статус единственного секретаря (Даши), не рабочая роль. */
  is_system_secretary: boolean;
  status: ColleagueStatus;
  archived: boolean;
  kind: ColleagueKind;
  participant_id: string | null;
  /** Справочные сведения внешнего коллеги; у внутреннего — null. */
  external_model: string | null;
  external_harness: string | null;
  created_at: string | null;
  revision: ColleagueRevision | null;
}

/**
 * Узкая проекция коллеги из проектного каталога (DOG-01.5 R2): только
 * данные, необходимые для выбора коллеги и отображения его состояния.
 * Без persona, конфигураций моделей, персональных подключений и
 * справочных сведений исполнительной инфраструктуры.
 */
export interface ProjectColleagueCatalogEntry {
  id: string;
  name: string;
  handle: string;
  portrait_path: string | null;
  kind: ColleagueKind;
  status: ColleagueStatus;
  participant_id: string | null;
}

export interface ColleagueCreateRequest {
  name: string;
  handle: string;
  /** Только для системного секретаря; обычные коллеги создаются без роли. */
  is_system_secretary?: boolean;
  kind?: ColleagueKind;
  persona_text: string | null;
  model_config_id: string | null;
  temperature?: number;
  max_tokens?: null;
  /** Локальный путь портрета из библиотеки `/portraits/*.webp`; может быть null. */
  portrait_path?: string | null;
  /** Только для kind: "external"; для внутреннего сервер отвечает 422. */
  external_model?: string | null;
  external_harness?: string | null;
}

/** PATCH: меняются только переданные поля; явный null очищает значение. */
export interface ColleaguePatchRequest {
  kind?: ColleagueKind | null;
  model_config_id?: string | null;
  persona_text?: string | null;
  name?: string;
  handle?: string;
  portrait_path?: string | null;
  external_model?: string | null;
  external_harness?: string | null;
}

export interface ColleagueHandleAvailability {
  handle: string;
  available: boolean;
  reason_code: 'handle_taken' | null;
  suggestion: string | null;
}

export interface ColleagueRepairResult {
  linked: string[];
  linked_count: number;
  with_participant: number;
}

export interface ColleagueStats {
  colleague_id: string;
  kind: ColleagueKind;
  assignments_total: number | null;
  submissions_total: number | null;
  reviews_total: number | null;
  model_runs_total: number | null;
}

export interface ColleagueRevisionCreateRequest {
  persona_text: string;
  model_config_id?: string | null;
  temperature?: number;
  max_tokens?: null;
}

export interface CompleteRequest {
  purpose?: RunPurpose;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  project_id?: string | null;
  model_config_id?: string | null;
  temperature?: number | null;
  max_tokens?: null;
}

export interface ModelRun {
  id: string;
  colleague_id: string | null;
  project_id: string | null;
  purpose: RunPurpose;
  provider_id: string;
  requested_model_id: string;
  actual_model_id: string;
  config_revision_id: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_amount: string | null;
  currency: string | null;
  latency_ms: number | null;
  status: ModelRunStatus;
  error_code: string | null;
  request_fingerprint: string | null;
  created_at: string | null;
}

export interface CompleteResult {
  run: ModelRun;
  content: string | null;
}

export interface ModelRunsPage {
  runs: ModelRun[];
  total: number;
  limit: number;
  offset: number;
}

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface Job {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  run_at: string | null;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  lease_epoch: number | null;
  last_error: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ModelBudget {
  id: string;
  scope: 'installation' | 'project';
  scope_id: string | null;
  period: 'monthly';
  limit_amount: string;
  spent_amount: string;
  currency: string;
  updated_at: string | null;
}

export interface BudgetUpsertRequest {
  limit_amount: number;
  currency?: string;
}

export type DocumentSourceKind = 'upload' | 'git_import';
export type DocumentKind = 'document' | 'draft_tz';
// KNOW-01: system knowledge categories and lifecycle statuses.
export type DocumentCategory = 'main' | 'concept' | 'decision' | 'reference';
export type DocumentStatus = 'draft' | 'approved' | 'archived';

export interface DocumentRevisionSummary {
  id: string;
  document_id: string;
  revision_number: number;
  sha256: string;
  source: string;
  created_by: string;
  created_at: string | null;
}

export interface DocumentRevisionDetail extends DocumentRevisionSummary {
  content: string;
}

export interface DocumentLinkInfo {
  to_document_id: string;
  created_at: string | null;
}

export interface ProjectDocument {
  id: string;
  project_id: string;
  key: string;
  title: string;
  source_kind: DocumentSourceKind;
  kind?: DocumentKind;
  dependency_keys?: string[];
  import_batch?: string | null;
  path: string | null;
  sha256?: string | null;
  // KNOW-01 catalog fields.
  category: DocumentCategory;
  status: DocumentStatus;
  summary: string | null;
  tags: string[];
  // State version for optimistic concurrency control (KNOW-01.2).
  row_version: number;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  latest: DocumentRevisionSummary | null;
  content: string | null;
  links?: DocumentLinkInfo[] | null;
}

export interface DocumentLinkTarget {
  to_document_id: string;
  key?: string;
  title?: string;
}

export interface DocumentCreateRequest {
  key: string;
  title: string;
  content: string;
  category?: DocumentCategory;
  summary?: string | null;
  tags?: string[];
  // Mandatory when the document already exists (KNOW-01.1/01.2).
  expected_row_version?: number;
}

export interface DocumentUpdateRequest {
  title?: string | null;
  summary?: string | null;
  category?: DocumentCategory | null;
  tags?: string[] | null;
  links?: string[] | null;
  content?: string | null;
  expected_row_version: number;
}

export interface DocumentStatusRequest {
  expected_row_version: number;
}

export interface DocumentRestoreRequest {
  expected_row_version: number;
}

export interface DocumentListParams {
  query?: string;
  category?: DocumentCategory;
  status?: DocumentStatus;
  tags?: string[];
}

export interface DocumentImportItem {
  key: string;
  title?: string | null;
  dependency_keys?: string[];
  source_path: string;
  sha256?: string | null;
}

export interface DocumentImportRequest {
  source?: string | null;
  kind?: 'repository' | 'draft_tz';
  import_batch?: string | null;
  documents?: DocumentImportItem[];
}

export interface DocumentImportResult {
  kind?: 'repository' | 'draft_tz';
  import_batch?: string | null;
  created: number;
  updated: number;
  unchanged: number;
  documents: Array<{
    document_id: string;
    key: string;
    title?: string;
    revision_number: number | null;
    sha256?: string;
    dependency_keys?: string[];
    import_batch?: string | null;
    kind?: DocumentKind;
    changed: boolean;
  }>;
}

export interface DocumentUploadRequest {
  key: string;
  title: string;
  content: string;
  category?: DocumentCategory;
  summary?: string | null;
  tags?: string[];
  expected_row_version?: number;
}

export interface DocumentUploadResult {
  document: ProjectDocument;
  changed: boolean;
}

export interface DocumentUpdateResult {
  document: ProjectDocument;
  changed: boolean;
}

export interface DocumentStatusResult {
  document: ProjectDocument;
}

export interface DocumentRestoreResult {
  document: ProjectDocument;
  revision: DocumentRevisionDetail;
}

export type ColleagueRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'failed';

export interface ColleagueRun {
  id: string;
  colleague_id: string | null;
  project_id: string;
  discussion_id: string;
  trigger_message_id: string | null;
  response_message_id: string | null;
  status: ColleagueRunStatus;
  error_code: string | null;
  steps: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface ContextManifestItem {
  kind?: string;
  ref?: string;
  tokens?: number;
  [key: string]: unknown;
}

export interface ContextManifest {
  id: string;
  run_id: string;
  project_id: string;
  colleague_revision_id: string | null;
  model_config_id: string | null;
  provider_id: string | null;
  purpose: string;
  items: ContextManifestItem[];
  dropped_items: ContextManifestItem[];
  token_estimate: number;
  token_limit: number;
  truncated: boolean;
  created_at: string | null;
}

export interface ColleagueToolCall {
  id: string;
  run_id: string;
  step: number;
  tool_name: string;
  arguments: Record<string, unknown>;
  allowed: boolean;
  result: unknown;
  reason_code: string | null;
  created_at: string | null;
}

export interface ColleagueRunDetail {
  run: ColleagueRun;
  manifest: ContextManifest | null;
  tool_calls: ColleagueToolCall[];
}

export type TaskProposalStatus = 'open' | 'accepted' | 'rejected';

export interface TaskProposal {
  id: string;
  project_id: string;
  colleague_id: string | null;
  run_id: string | null;
  discussion_id: string | null;
  title: string;
  description: string | null;
  risk: RiskLevel;
  autonomy: AutonomyLevel;
  formality: FormalityLevel;
  source_refs: Array<Record<string, unknown>>;
  status: TaskProposalStatus;
  created_task_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string | null;
}

export interface TaskProposalDecisionResult {
  proposal: TaskProposal;
  task?: Task;
}

export type PublicationMethod =
  | 'github_confirmed'
  | 'manual'
  | 'manual_confirmation'
  | 'manual_claim';

export type PublicationState =
  | 'pending'
  | 'claimed'
  | 'confirmed'
  | 'needs_attention'
  | 'reconcile_failed';

export type ChecksState =
  | 'success'
  | 'failure'
  | 'pending'
  | 'unknown'
  | 'passed'
  | 'failed'
  | 'absent';

export type ChecksSource = 'checks' | 'actions';

export interface RepositoryBinding {
  id: string;
  project_id: string;
  provider: string;
  owner: string;
  name: string;
  base_branch: string;
  api_base_url: string;
  is_enabled: boolean;
  token: string | null;
  created_by: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface RepositoryUpsertRequest {
  replace_token?: boolean;
  owner: string;
  name: string;
  base_branch?: string;
  token?: string | null;
  api_base_url?: string | null;
  is_enabled?: boolean;
}

export interface RepositoryTestResult {
  ok: boolean;
  error_code: string | null;
  branch: string;
  sha: string | null;
}

export interface GitCommitFact {
  ok: boolean;
  error_code: string | null;
  exists: boolean;
  sha?: string;
  parents?: string[];
  message_subject?: string;
  author_date?: string | null;
  tree_sha?: string | null;
}

export interface SubmissionComparison {
  submission_id: string;
  base_sha: string;
  base_branch: string;
  head_sha: string;
  compare: GitCompareFact;
  checks: GitChecksFact;
  url: string | null;
}

export interface GitCompareFact {
  ok: boolean;
  error_code: string | null;
  status: string | null;
  ahead_by: number;
  behind_by: number;
  files_changed: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  files: string[];
  merge_base_sha?: string | null;
  base_commit_sha?: string | null;
  head_commit_sha?: string | null;
}

export interface GitChecksFact {
  ok: boolean;
  error_code: string | null;
  state: ChecksState;
  source?: ChecksSource;
  total: number;
  failed_names: string[];
}

export interface GitProtectionFact {
  ok: boolean;
  error_code: string | null;
  protected: boolean;
  required_checks: string[];
  required_reviews: number;
  weak_protection: boolean;
}

export interface GitVerifyResult {
  ok: boolean;
  error_code: string | null;
  verify: {
    ok: boolean;
    error_code: string | null;
    contained_in_base: boolean;
    rebase_required: boolean;
    base_drift: boolean;
  };
  commit: GitCommitFact;
  compare: GitCompareFact;
  checks: GitChecksFact;
  protection: GitProtectionFact;
  sha: string;
  base_branch: string;
  manual_merge_required: boolean;
}

export interface Publication {
  id: string | null;
  project_id: string | null;
  task_id: string | null;
  submission_id: string | null;
  branch: string | null;
  head_sha: string | null;
  reviewed_head_sha: string | null;
  repo_full_name: string | null;
  base_branch: string | null;
  base_branch_snapshot: string | null;
  merged_sha: string | null;
  base_sha_at_create: string | null;
  base_sha_at_confirm: string | null;
  ancestry_proof: Record<string, unknown> | null;
  deadline_at: string | null;
  reason: string | null;
  confirmed_at: string | null;
  confirmed_by: string | null;
  method: PublicationMethod | null;
  checks_state: ChecksState | null;
  checks_alternative_evidence: Record<string, unknown> | null;
  state: PublicationState | null;
  reconcile_attempts: number;
  reconcile_error: string | null;
  last_reconcile_at: string | null;
}

export interface PublicationCreateRequest {
  merged_sha: string;
  branch?: string | null;
  manual?: boolean;
  await_merge?: boolean;
  reason?: string | null;
  pr_number?: number | null;
}

export interface PublicationResult {
  publication: Publication;
  created?: boolean;
  warning?: string | null;
  reason_code?: string | null;
}

export interface PublicationRecheckRequest {
  reason: string;
}

export interface PublicationRecheckResult {
  publication: Publication;
}

export interface TotpEnableResponse {
  secret: string;
  provisioning_uri: string;
  backup_codes: string[];
}

export interface TotpVerifyResponse {
  totp_enabled: boolean;
}

export interface TotpDisableResponse {
  totp_enabled: boolean;
}

export type HarnessScope =
  | 'assignment:read'
  | 'assignment:claim'
  | 'submission:write'
  | 'blocker:write'
  | 'review:request'
  | 'coordination:read'
  | 'lead:manage';

export interface RepositoryIdentity {
  id: string;
  provider: string;
  owner: string;
  name: string;
  base_branch: string;
  fingerprint: string;
}

export interface TokenOptions {
  repository?: RepositoryIdentity | null;
  assignments: { id: string; number: number; title: string }[];
  documents: { id: string; key: string; number: number; sha256: string }[];
}

export interface ProjectToken {
  repository_snapshot?: (RepositoryIdentity & { base_sha: string }) | null;
  document_revision_ids?: string[];
  id: string;
  project_id: string | null;
  assignment_id: string | null;
  name: string;
  scopes: string[];
  created_at: string | null;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

export type ProjectTokenList = {
  tokens: ProjectToken[];
};

export interface ProjectTokenCreateRequest {
  repository_fingerprint?: string;
  document_revision_ids?: string[];
  name: string;
  scopes: HarnessScope[];
  assignment_id?: string | null;
  expires_in_days: number;
}

export interface ProjectTokenCreated {
  token: ProjectToken;
  raw_token?: string;
}

export interface OwnSession {
  id: string;
  current: boolean;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}
