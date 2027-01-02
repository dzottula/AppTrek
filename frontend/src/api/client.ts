import type {
  Direction, DirectionInput, DirectionState, OwnSession, ProjectActivity, ProjectTaskStructure,
  TaskExecution, TaskLinkKind, TaskPlacement,
} from './types';
import type {
  Approval,
  ApprovalCreateRequest,
  BootstrapRequest,
  BudgetUpsertRequest,
  Colleague,
  ColleagueCreateRequest,
  ColleagueHandleAvailability,
  ColleaguePatchRequest,
  ColleagueRepairResult,
  ProjectColleagueCatalogEntry,
  ColleagueRevision,
  ColleagueRevisionCreateRequest,
  ColleagueRun,
  ColleagueRunDetail,
  ColleagueStats,
  CompleteRequest,
  CompleteResult,
  Decision,
  Discussion,
  DiscussionCreateRequest,
  DiscussionPatchRequest,
  DocumentImportRequest,
  DocumentImportResult,
  DocumentListParams,
  DocumentRestoreRequest,
  DocumentRestoreResult,
  DocumentRevisionDetail,
  DocumentRevisionSummary,
  DocumentStatusRequest,
  DocumentStatusResult,
  DocumentUpdateRequest,
  DocumentUpdateResult,
  DocumentUploadRequest,
  DocumentUploadResult,
  Evidence,
  EvidenceCreateRequest,
  GitVerifyResult,
  Idea,
  IdeaCreateInput,
  IdeaDecisionInput,
  IdeaDetail,
  IdeaMessage,
  KnowledgeProposal,
  KnowledgeProposalDecisionRequest,
  KnowledgeProposalDetail,
  ProposalStateRequest,
  SecretaryChannel,
  SecretaryMessage,
  SecretaryTurn,
  SubmissionComparison,
  Invitation,
  InvitationAcceptRequest,
  InvitationAcceptResult,
  InvitationAcceptSuccess,
  InvitationAcceptTotpRequest,
  InvitationCreateRequest,
  Job,
  LoginRequest,
  LoginResult,
  LoginSuccess,
  LoginTotpRequest,
  MeResponse,
  Message,
  MessageCreateRequest,
  MessagePatchRequest,
  MessageRevision,
  ModelBudget,
  ModelConfig,
  ModelConfigCheckResult,
  ModelConfigCreateRequest,
  ModelConfigPatchRequest,
  ModelProvider,
  ModelProviderCreateRequest,
  ModelProviderDraftTestRequest,
  ModelProviderRefreshResult,
  ModelProviderTestResult,
  ModelRun,
  ModelRunsPage,
  Participant,
  PolicyDecision,
  Project,
  ProjectCreateRequest,
  ProjectMember,
  ProjectDocument,
  ProjectToken,
  ProjectTokenCreateRequest,
  ProjectTokenCreated,
  ProjectTokenList,
  TokenOptions,
  Proposal,
  Publication,
  PublicationCreateRequest,
  PublicationRecheckRequest,
  PublicationRecheckResult,
  PublicationResult,
  RepositoryBinding,
  RepositoryTestResult,
  RepositoryUpsertRequest,
  ProposalCreateRequest,
  ProposalDecisionRequest,
  ResumeRequest,
  Review,
  ReviewCreateRequest,
  SpecRevision,
  SpecRevisionCreateRequest,
  StopRequest,
  StopState,
  Submission,
  SubmissionCreateRequest,
  Task,
  TaskCommandRequest,
  TaskCreateRequest,
  TaskEvent,
  TaskProposal,
  TaskProposalDecisionResult,
  TaskProposalStatus,
  TotpDisableResponse,
  TotpEnableResponse,
  TotpVerifyResponse,
  VoteList,
  VoteResult,
} from './types';

export interface HealthResponse {
  status: string;
}

export interface ReadyResponse {
  status: string;
  database: string;
}

export interface VersionResponse {
  name: string;
  version: string;
  environment: string;
}

export interface SystemApiClient {
  getHealth: () => Promise<HealthResponse>;
  getReady: () => Promise<ReadyResponse>;
  getVersion: () => Promise<VersionResponse>;
}

/** KNOW-04: канал Даши проекта (одно обсуждение kind='secretary'). */
export interface SecretaryChatApi {
  key: () => string;
  read: (projectId: string, before?: number) => Promise<SecretaryChannel>;
  send: (
    projectId: string,
    body: { body: string; client_message_id?: string | null },
    key: string,
  ) => Promise<{ message: SecretaryMessage; turns: SecretaryTurn[] }>;
  /** KNOW-04.2: остановка активного хода (200 SecretaryTurn; 404 чужой; 409 stale_turn_generation). */
  stop: (projectId: string, runId: string, generation: string | null) => Promise<SecretaryTurn>;
}

/** KNOW-04 (этап 2): предложения Даши по знаниям и решения по ним. */
export interface KnowledgeProposalsApi {
  list: (projectId: string) => Promise<{ proposals: KnowledgeProposal[] }>;
  get: (proposalId: string) => Promise<{ proposal: KnowledgeProposalDetail }>;
  decide: (
    proposalId: string,
    body: KnowledgeProposalDecisionRequest,
  ) => Promise<{ decision: Decision; proposal: KnowledgeProposal }>;
  defer: (
    proposalId: string,
    body: ProposalStateRequest,
  ) => Promise<{ proposal: KnowledgeProposal }>;
  reopen: (
    proposalId: string,
    body: ProposalStateRequest,
  ) => Promise<{ proposal: KnowledgeProposal }>;
}

export interface AppTrekApiClient extends SystemApiClient {
  bootstrap: (body: BootstrapRequest, setupToken?: string) => Promise<Participant>;
  login: (body: LoginRequest) => Promise<LoginResult>;
  loginTotp: (body: LoginTotpRequest) => Promise<LoginSuccess>;
  listSessions: () => Promise<{ sessions: OwnSession[] }>;
  revokeSession: (id: string) => Promise<void>;
  changePassword: (current: string, next: string) => Promise<void>;
  logout: () => Promise<void>;
  getMe: () => Promise<MeResponse>;

  listProjects: () => Promise<Project[]>;
  getProject: (projectId: string) => Promise<Project>;
  saveManagement: (id: string, body: import('./types').ManagementSettings) =>
    Promise<import('./types').ManagementState>;
  getStrategyChannel: (projectId: string, before?: number, taskId?: string) =>
    Promise<import('./types').StrategyChannel>;
  sendStrategyMessage: (
    projectId: string,
    body: {
      body: string;
      target: 'lead' | 'advisor' | 'all';
      lead_version: number;
      advisor_version: number;
    },
    key: string,
    taskId?: string,
  ) => Promise<{
    message: import('./types').StrategyMessage;
    turns: import('./types').StrategyTurn[];
  }>;
  controlStrategyTurn: (
    projectId: string,
    runId: string,
    action: 'stop' | 'resume',
    generation: string | null,
    taskId?: string,
  ) => Promise<import('./types').StrategyTurn>;
  decideManagementProposal: (projectId: string, proposalId: string, digest: string,
    decision: 'accept' | 'reject', taskId?: string) => Promise<{ proposal: import('./types').ManagementProposal }>;
  createProject: (body: ProjectCreateRequest) => Promise<Project>;
  archiveProject: (
    projectId: string,
    body: { expected_version: number },
  ) => Promise<Project>;

  getProjectBudget: (projectId: string) => Promise<ModelBudget | null>;
  putProjectBudget: (
    projectId: string,
    body: BudgetUpsertRequest,
  ) => Promise<ModelBudget>;

  listTasks: (projectId: string) => Promise<Task[]>;
  listIdeas: (projectId: string) => Promise<{ ideas: Idea[]; total: number }>;
  createIdea: (projectId: string, body: IdeaCreateInput, key: string) => Promise<{ idea: Idea }>;
  getIdea: (ideaId: string) => Promise<IdeaDetail>;
  updateIdea: (
    ideaId: string,
    body: { expected_version: number; title?: string; description?: string | null; category?: string | null },
  ) => Promise<{ idea: Idea }>;
  addIdeaMessage: (ideaId: string, body: { body: string }) => Promise<{ message: IdeaMessage }>;
  decideIdea: (ideaId: string, body: IdeaDecisionInput) => Promise<{ idea: Idea }>;
  getTaskStructure: (projectId: string) => Promise<ProjectTaskStructure>;
  getProjectActivity: (projectId: string) => Promise<{ events: ProjectActivity[] }>;
  getTaskExecution: (taskId: string) => Promise<TaskExecution>;
  getAssignmentPackage: (taskId: string) => Promise<import('./types').AssignmentPackage>;
  confirmAssignmentDelivery: (taskId: string, body: {
    expected_version: number; assignment_id: string; spec_revision_id: string;
  }) => Promise<unknown>;
  resolveAssignmentBlocker: (projectId: string, assignmentId: string, blockerId: string, comment: string) => Promise<unknown>;
  createDirection: (projectId: string, input: DirectionInput, key: string) => Promise<{ direction: Direction }>;
  updateDirection: (projectId: string, id: string, body: {
    expected_version: number; name: string; description: string | null; state: DirectionState;
  }) => Promise<{ direction: Direction }>;
  moveTask: (task: Task, placement: TaskPlacement) => Promise<{ task: Task }>;
  changeTaskLink: (task: Task, target: string, kind: TaskLinkKind, remove?: boolean) => Promise<{ task: Task }>;
  changeTeam: (task: Task, team: NonNullable<Task['team']>) => Promise<Task>;
  createTask: (projectId: string, body: TaskCreateRequest) => Promise<Task>;
  getTask: (taskId: string) => Promise<Task>;
  runTaskCommand: (taskId: string, body: TaskCommandRequest) => Promise<Task>;
  createSpecRevision: (
    taskId: string,
    body: SpecRevisionCreateRequest,
  ) => Promise<SpecRevision>;
  listSpecRevisions: (taskId: string) => Promise<SpecRevision[]>;
  decideSpecRevision: (taskId: string, revisionId: string, body: {
    decision: 'discuss' | 'return' | 'approve'; expected_version: number; reason?: string;
  }) => Promise<Task>;
  listTaskEvents: (taskId: string) => Promise<TaskEvent[]>;
  getPolicyDecision: (taskId: string, action: string) => Promise<PolicyDecision>;

  createSubmission: (
    taskId: string,
    body: SubmissionCreateRequest,
  ) => Promise<Submission>;
  listTaskSubmissions: (taskId: string) => Promise<Submission[]>;
  acceptTaskResult: (taskId: string, body: import('./types').ResultAcceptanceRequest) => Promise<unknown>;
  getReviewPackage: (taskId: string, submissionId: string) => Promise<{ markdown: string }>;
  createReview: (taskId: string, body: ReviewCreateRequest) => Promise<Review>;
  createApproval: (
    taskId: string,
    body: ApprovalCreateRequest,
  ) => Promise<Approval>;
  verifyCiEvidence: (taskId: string, submissionId: string, key: string) => Promise<Evidence>;
  createEvidence: (
    taskId: string,
    body: EvidenceCreateRequest,
  ) => Promise<Evidence>;

  listDiscussions: (projectId: string) => Promise<Discussion[]>;
  createDiscussion: (
    projectId: string,
    body: DiscussionCreateRequest,
  ) => Promise<Discussion>;
  getDiscussion: (discussionId: string) => Promise<Discussion>;
  patchDiscussion: (
    discussionId: string,
    body: DiscussionPatchRequest,
  ) => Promise<Discussion>;
  listMessages: (discussionId: string) => Promise<Message[]>;
  createMessage: (
    discussionId: string,
    body: MessageCreateRequest,
  ) => Promise<Message>;
  editMessage: (messageId: string, body: MessagePatchRequest) => Promise<Message>;
  listMessageRevisions: (messageId: string) => Promise<MessageRevision[]>;
  listProposals: (discussionId: string) => Promise<Proposal[]>;
  createProposal: (
    discussionId: string,
    body: ProposalCreateRequest,
  ) => Promise<Proposal>;
  decideProposal: (
    proposalId: string,
    body: ProposalDecisionRequest,
  ) => Promise<Decision>;

  listDocuments: (
    projectId: string,
    params?: DocumentListParams,
  ) => Promise<ProjectDocument[]>;
  uploadDocument: (
    projectId: string,
    body: DocumentUploadRequest,
  ) => Promise<DocumentUploadResult>;
  importDocuments: (
    projectId: string,
    body?: DocumentImportRequest,
  ) => Promise<DocumentImportResult>;
  getDocument: (documentId: string) => Promise<ProjectDocument>;
  listDocumentRevisions: (
    documentId: string,
  ) => Promise<DocumentRevisionSummary[]>;
  // KNOW-01/KNOW-02: catalog editing, lifecycle and history.
  updateDocument: (
    documentId: string,
    body: DocumentUpdateRequest,
  ) => Promise<DocumentUpdateResult>;
  approveDocument: (
    documentId: string,
    body: DocumentStatusRequest,
  ) => Promise<DocumentStatusResult>;
  archiveDocument: (
    documentId: string,
    body: DocumentStatusRequest,
  ) => Promise<DocumentStatusResult>;
  restoreDocumentRevision: (
    documentId: string,
    revisionNumber: number,
    body: DocumentRestoreRequest,
  ) => Promise<DocumentRestoreResult>;
  getDocumentRevision: (
    documentId: string,
    revisionNumber: number,
  ) => Promise<DocumentRevisionDetail>;

  listDiscussionRuns: (discussionId: string) => Promise<ColleagueRun[]>;
  getRun: (runId: string) => Promise<ColleagueRunDetail>;
  listTaskProposals: (
    projectId: string,
    status?: TaskProposalStatus,
  ) => Promise<TaskProposal[]>;
  approveTaskProposal: (
    proposalId: string,
  ) => Promise<TaskProposalDecisionResult>;
  rejectTaskProposal: (
    proposalId: string,
  ) => Promise<TaskProposalDecisionResult>;

  listVotes: (taskId: string) => Promise<VoteList>;
  castVote: (taskId: string, weight?: number) => Promise<VoteResult>;
  removeVote: (taskId: string) => Promise<void>;

  listParticipants: () => Promise<Participant[]>;
  listProjectMembers: (projectId: string) => Promise<ProjectMember[]>;
  setFunctions: (projectId: string, members: ProjectMember[], updated: ProjectMember[]) => Promise<ProjectMember[]>;
  saveProjectTeam: (projectId: string, body: import('./types').ProjectTeamUpdate) => Promise<{members: ProjectMember[]}>;
  addProjectMember: (
    projectId: string,
    participantId: string,
    role: string,
    options?: {require_new?: boolean; initial_function?: import('./types').FunctionName; expected_functions?: ProjectMember['functions']; expected_role?: string},
  ) => Promise<ProjectMember>;
  removeProjectMember: (
    projectId: string,
    participantId: string,
  ) => Promise<void>;
  createInvitation: (body: InvitationCreateRequest) => Promise<Invitation>;
  acceptInvitation: (
    invitationId: string,
    body: InvitationAcceptRequest,
  ) => Promise<InvitationAcceptResult>;
  acceptInvitationTotp: (
    invitationId: string,
    body: InvitationAcceptTotpRequest,
  ) => Promise<InvitationAcceptSuccess>;

  listModelProviders: () => Promise<ModelProvider[]>;
  createModelProvider: (
    body: ModelProviderCreateRequest,
  ) => Promise<ModelProvider>;
  patchModelProvider: (
    providerId: string,
    body: Partial<ModelProviderCreateRequest> & { is_enabled?: boolean },
  ) => Promise<ModelProvider>;
  deleteModelProvider: (providerId: string) => Promise<void>;
  /** Saved provider check: connection and authorization only, nothing is generated. */
  testModelProvider: (providerId: string) => Promise<ModelProviderTestResult>;
  testModelProviderDraft: (
    body: ModelProviderDraftTestRequest,
  ) => Promise<ModelProviderTestResult>;
  refreshProviderModels: (
    providerId: string,
  ) => Promise<ModelProviderRefreshResult>;

  listModelConfigs: () => Promise<ModelConfig[]>;
  createModelConfig: (
    body: ModelConfigCreateRequest,
  ) => Promise<ModelConfig>;
  patchModelConfig: (
    configId: string,
    body: ModelConfigPatchRequest,
  ) => Promise<ModelConfig>;
  deleteModelConfig: (configId: string) => Promise<void>;
  /** Saved model check: one short generation against the stored configuration. */
  checkModelConfig: (configId: string) => Promise<ModelConfigCheckResult>;

  listJobs: (limit?: number) => Promise<Job[]>;

  listColleagues: () => Promise<Colleague[]>;
  listProjectColleagues: (projectId: string) => Promise<ProjectColleagueCatalogEntry[]>;
  getColleague: (colleagueId: string) => Promise<Colleague>;
  listColleagueRevisions: (colleagueId: string) => Promise<ColleagueRevision[]>;
  createColleague: (body: ColleagueCreateRequest) => Promise<Colleague>;
  updateColleague: (
    colleagueId: string,
    body: ColleaguePatchRequest,
  ) => Promise<Colleague>;
  getColleagueStats: (colleagueId: string) => Promise<ColleagueStats>;
  addColleagueRevision: (
    colleagueId: string,
    body: ColleagueRevisionCreateRequest,
  ) => Promise<ColleagueRevision>;
  disableColleague: (colleagueId: string) => Promise<Colleague>;
  enableColleague: (colleagueId: string) => Promise<Colleague>;
  archiveColleague: (colleagueId: string) => Promise<Colleague>;
  restoreColleague: (colleagueId: string) => Promise<Colleague>;
  checkColleagueHandle: (
    handle: string,
  ) => Promise<ColleagueHandleAvailability>;
  repairColleagueParticipants: () => Promise<ColleagueRepairResult>;
  completeColleague: (
    colleagueId: string,
    body: CompleteRequest,
  ) => Promise<CompleteResult>;

  listModelRuns: (
    limit?: number,
    offset?: number,
    projectId?: string | null,
  ) => Promise<ModelRunsPage>;
  getModelRun: (runId: string) => Promise<ModelRun>;

  getInstallationBudget: () => Promise<ModelBudget | null>;
  putInstallationBudget: (body: BudgetUpsertRequest) => Promise<ModelBudget>;

  totpEnable: () => Promise<TotpEnableResponse>;
  totpVerify: (code: string) => Promise<TotpVerifyResponse>;
  totpDisable: (password: string) => Promise<TotpDisableResponse>;

  getStopState: () => Promise<StopState>;
  stop: (body: StopRequest) => Promise<StopState>;
  resume: (body: ResumeRequest) => Promise<StopState>;

  getRepository: (projectId: string) => Promise<RepositoryBinding | null>;
  putRepository: (
    projectId: string,
    body: RepositoryUpsertRequest,
  ) => Promise<RepositoryBinding>;
  testRepository: (projectId: string) => Promise<RepositoryTestResult>;
  tokenOptions: (projectId: string) => Promise<TokenOptions>;
  listProjectTokens: (projectId: string) => Promise<ProjectToken[]>;
  createProjectToken: (
    projectId: string,
    body: ProjectTokenCreateRequest,
  ) => Promise<ProjectTokenCreated>;
  revokeProjectToken: (
    projectId: string,
    tokenId: string,
  ) => Promise<ProjectToken>;
  compareSubmission: (taskId: string, submissionId: string) => Promise<SubmissionComparison>;
  verifyGit: (
    projectId: string,
    body: { sha?: string; branch?: string; base_branch?: string },
  ) => Promise<GitVerifyResult>;
  getPublication: (taskId: string) => Promise<Publication | null>;
  confirmPublication: (
    taskId: string,
    body: PublicationCreateRequest,
  ) => Promise<PublicationResult>;
  recheckPublication: (
    taskId: string,
    body: PublicationRecheckRequest,
  ) => Promise<PublicationRecheckResult>;

  secretaryChat: SecretaryChatApi;
  knowledgeProposals: KnowledgeProposalsApi;
}

export function eventStreamUrl(lastEventId?: number | null): string {
  const base = `${API_BASE}/api/v1/events/stream`;
  if (lastEventId && lastEventId > 0) {
    return `${base}?last_event_id=${lastEventId}`;
  }
  return base;
}

const API_BASE = import.meta.env.VITE_API_BASE ?? '';

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

export class ApiError extends Error {
  operation_id?: string;
  readonly status: number;
  readonly reason_code: string;
  readonly detail: string;
  readonly reasons: unknown[];

  constructor(
    status: number,
    reason_code: string,
    detail: string,
    reasons: unknown[] = [],
  ) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.reason_code = reason_code;
    this.detail = detail;
    this.reasons = reasons;
  }
}

function extractDetail(detail: unknown): string | null {
  if (typeof detail === 'string') {
    return detail;
  }
  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          const loc = Array.isArray(record.loc) ? record.loc.join('.') : '';
          const msg = typeof record.msg === 'string' ? record.msg : '';
          if (msg) {
            return loc ? `${loc}: ${msg}` : msg;
          }
        }
        return typeof item === 'string' ? item : '';
      })
      .filter(Boolean);
    return parts.length ? parts.join('; ') : null;
  }
  return null;
}

async function toApiError(response: Response): Promise<ApiError> {
  let payload: Record<string, unknown> = {};
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object') {
      payload = body as Record<string, unknown>;
    }
  } catch {
    // A non-JSON error body is still surfaced through the status code.
  }

  const reasonCode =
    typeof payload.reason_code === 'string'
      ? payload.reason_code
      : `http_${response.status}`;
  const detail =
    extractDetail(payload.detail) ??
    (response.statusText || `HTTP ${response.status}`);
  const reasons = Array.isArray(payload.reasons) ? payload.reasons : [];

  return new ApiError(response.status, reasonCode, detail, reasons);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
}

export function sessionEnded(error: unknown) {
  return error instanceof ApiError && error.status === 401 &&
    error.detail === 'authentication required';
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const initialToken = csrfToken;
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json' };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (method !== 'GET' && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  if (options.headers) {
    Object.assign(headers, options.headers);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    throw new ApiError(
      0,
      'network_error',
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!response.ok) {
    const error = await toApiError(response);
    if (initialToken && initialToken === csrfToken && sessionEnded(error) &&
        !['/api/v1/auth/login', '/api/v1/auth/login/totp', '/api/v1/auth/logout', '/api/v1/auth/me'].includes(path)) {
      window.dispatchEvent(new Event('apptrek:session-ended'));
    }
    error.operation_id = response.headers?.get('X-Operation-ID') ?? undefined;
    throw error;
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  if (!text) {
    return undefined as T;
  }

  const payload = JSON.parse(text);
  const operation = response.headers?.get('X-Operation-ID');
  if (operation && payload && typeof payload === 'object') payload.operation_id = operation;
  return payload as T;
}

function unwrap<T>(payload: Record<string, T>, key: string): T {
  return payload[key];
}

function managementConversation(projectId: string, taskId?: string): string {
  return `/api/v1/projects/${projectId}${taskId ? `/tasks/${taskId}/management` : '/strategy'}/channel`;
}

function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

const managementPath = (id: string) => `/api/v1/projects/${id}/management/channel`;

export const managementChat = {
  key: newIdempotencyKey,
  open: (id: string) => request<{ id: string }>(managementPath(id), { method: 'POST' }),
  read: (id: string, before?: number) => request<import('./types').ManagementChannel>(
    managementPath(id) + (before === undefined ? '' : `?before=${before}`)),
  send: (id: string, body: { body: string; intent: 'note' | 'request_reply' | 'reply';
    lead_version: number; run_id?: string | null }, key: string) =>
    request(`${managementPath(id)}/messages`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  control: (id: string, turn: string, action: 'stop' | 'resume', generation: string | null) =>
    request(`${managementPath(id)}/turns/${turn}/${action}`, {
      method: 'POST', body: { generation },
    }),
  preparePlan: (id: string, body: { request: string; lead_version: number; base_revision_id?: string | null; progress_version?: number }, key: string) =>
    request<import('./types').ManagementConsultation>(`${managementPath(id)}/plan-proposals`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  respondPlan: (id: string, consultation: string, response: string, key: string) =>
    request<import('./types').ManagementConsultation>(`${managementPath(id)}/plan-proposals/${consultation}/responses`, {
      method: 'POST', body: { response }, headers: { 'Idempotency-Key': key },
    }),
  cancelPlan: (id: string, consultation: string, key: string) =>
    request<import('./types').ManagementConsultation>(`${managementPath(id)}/plan-proposals/${consultation}/cancel`, {
      method: 'POST', headers: { 'Idempotency-Key': key },
    }),
  consultationInput: (id: string) =>
    request<import('./types').ConsultationInput>(`${managementPath(id)}/consultation-input`),
  consultation: (id: string, consultationId: string) =>
    request<import('./types').ManagementConsultation>(`${managementPath(id)}/consultations/${consultationId}`),
  plans: (id: string, before?: number) => request<import('./types').PlanState>(
    `${managementPath(id)}/plans${before === undefined ? '' : `?before=${before}`}`),
  planCommand: (id: string, revision: string, action: 'decisions' | 'advance', body: object, key: string) =>
    request<import('./types').PlanState>(`${managementPath(id)}/plans/${revision}/${action}`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  latestBatch: (id: string) =>
    request<import('./types').TaskBatch | null>(`${managementPath(id)}/task-batches/latest`),
  prepareBatch: (id: string, body: { revision_id: string; progress_version: number; reason: string }, key: string) =>
    request<import('./types').TaskBatch>(`${managementPath(id)}/task-batches`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  batchCommand: (id: string, batch: string, operation: 'response' | 'decision' | 'resolve' | 'cancel', body: object, key: string) =>
    request<import('./types').TaskBatch>(`${managementPath(id)}/task-batches/${batch}/${operation}`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
};

export const apiClient: AppTrekApiClient = {
  getHealth: () => request<HealthResponse>('/api/v1/health'),
  getReady: () => request<ReadyResponse>('/api/v1/ready'),
  getVersion: () => request<VersionResponse>('/api/v1/version'),

  bootstrap: async (body, setupToken) => {
    const token = setupToken?.trim();
    return unwrap(
      await request<{ participant: Participant }>('/api/v1/auth/bootstrap', {
        method: 'POST',
        body,
        headers: token ? { 'X-Setup-Token': token } : undefined,
      }),
      'participant',
    );
  },

  login: (body) =>
    request<LoginResult>('/api/v1/auth/login', { method: 'POST', body }),

  loginTotp: (body) =>
    request<LoginSuccess>('/api/v1/auth/login/totp', { method: 'POST', body }),

  logout: () =>
    request<void>('/api/v1/auth/logout', { method: 'POST' }),

  listSessions: () => request('/api/v1/auth/sessions'),
  revokeSession: (id) => request('/api/v1/auth/sessions/' + encodeURIComponent(id), { method: 'DELETE' }),
  changePassword: (current, next) => request('/api/v1/auth/password', {
    method: 'POST', body: { current_password: current, new_password: next },
  }),

  getMe: () => request<MeResponse>('/api/v1/auth/me'),

  listProjects: async () =>
    unwrap(
      await request<{ projects: Project[] }>('/api/v1/projects'),
      'projects',
    ),

  saveManagement: (id, body) => request(`/api/v1/projects/${id}/management/settings`, {
    method: 'PUT', body, headers: { 'Idempotency-Key': newIdempotencyKey() },
  }),
  getStrategyChannel: (projectId, before, taskId) =>
    request<import('./types').StrategyChannel>(
      `${managementConversation(projectId, taskId)}${before === undefined ? '' : `?before=${before}`}`,
    ),
  sendStrategyMessage: (projectId, body, key, taskId) =>
    request<{ message: import('./types').StrategyMessage; turns: import('./types').StrategyTurn[] }>(
      `${managementConversation(projectId, taskId)}/messages`, {
        method: 'POST', body, headers: { 'Idempotency-Key': key },
      }),
  controlStrategyTurn: (projectId, runId, action, generation, taskId) =>
    request<import('./types').StrategyTurn>(
      `${managementConversation(projectId, taskId)}/turns/${runId}/${action}`, {
        method: 'POST', body: { generation },
      }),
  decideManagementProposal: (projectId, proposalId, digest, decision, taskId) =>
    request(`${managementConversation(projectId, taskId)}/proposals/${proposalId}/decision`, {
      method: 'POST', body: { digest, decision },
    }),
  getProject: async (projectId) =>
    unwrap(
      await request<{ project: Project }>(`/api/v1/projects/${projectId}`),
      'project',
    ),

  createProject: async (body) =>
    unwrap(
      await request<{ project: Project }>('/api/v1/projects', {
        method: 'POST',
        body,
      }),
      'project',
    ),

  archiveProject: async (projectId, body) =>
    unwrap(
      await request<{ project: Project }>(
        `/api/v1/projects/${projectId}/archive`,
        { method: 'POST', body },
      ),
      'project',
    ),

  getProjectBudget: async (projectId) =>
    unwrap(
      await request<{ budget: ModelBudget | null }>(
        `/api/v1/projects/${projectId}/budget`,
      ),
      'budget',
    ),

  putProjectBudget: async (projectId, body) =>
    unwrap(
      await request<{ budget: ModelBudget }>(
        `/api/v1/projects/${projectId}/budget`,
        { method: 'PUT', body },
      ),
      'budget',
    ),

  getTaskStructure: (projectId) =>
    request<ProjectTaskStructure>(`/api/v1/projects/${projectId}/task-structure`),
  getProjectActivity: (projectId) =>
    request<{ events: ProjectActivity[] }>(`/api/v1/projects/${projectId}/activity`),
  getTaskExecution: (taskId) =>
    request<TaskExecution>(`/api/v1/tasks/${taskId}/execution`),
  getAssignmentPackage: (taskId) =>
    request<import('./types').AssignmentPackage>(`/api/v1/tasks/${taskId}/assignment-package`),
  confirmAssignmentDelivery: (taskId, body) =>
    request<unknown>(`/api/v1/tasks/${taskId}/assignment-package/delivery`, { method: 'POST', body }),
  resolveAssignmentBlocker: (projectId, assignmentId, blockerId, comment) =>
    request<unknown>(`/api/v1/projects/${projectId}/assignments/${assignmentId}/blockers/${blockerId}/resolve`, {
      method: 'POST', body: { comment },
    }),
  createDirection: (projectId, body, key) =>
    request<{ direction: Direction }>(`/api/v1/projects/${projectId}/directions`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  updateDirection: (projectId, id, body) =>
    request<{ direction: Direction }>(`/api/v1/projects/${projectId}/directions/${id}`, {
      method: 'PATCH', body,
    }),
  moveTask: (task, placement) => request<{ task: Task }>(`/api/v1/tasks/${task.id}/structure`, {
    method: 'PATCH', body: { expected_version: task.version, ...placement },
  }),
  changeTaskLink: (task, target, kind, remove = false) => request<{ task: Task }>(
    `/api/v1/tasks/${task.id}/links`, {
      method: 'POST',
      body: { expected_version: task.version, target_task_id: target, kind, remove },
    },
  ),
  listTasks: async (projectId) =>
    unwrap(
      await request<{ tasks: Task[] }>(
        `/api/v1/projects/${projectId}/tasks`,
      ),
      'tasks',
    ),

  listIdeas: (projectId) =>
    request<{ ideas: Idea[]; total: number }>(`/api/v1/projects/${projectId}/ideas`),
  createIdea: (projectId, body, key) =>
    request<{ idea: Idea }>(`/api/v1/projects/${projectId}/ideas`, {
      method: 'POST', body, headers: { 'Idempotency-Key': key },
    }),
  getIdea: (ideaId) => request<IdeaDetail>(`/api/v1/ideas/${ideaId}`),
  updateIdea: (ideaId, body) =>
    request<{ idea: Idea }>(`/api/v1/ideas/${ideaId}`, { method: 'PATCH', body }),
  addIdeaMessage: (ideaId, body) =>
    request<{ message: IdeaMessage }>(`/api/v1/ideas/${ideaId}/messages`, {
      method: 'POST', body,
    }),
  decideIdea: (ideaId, body) =>
    request<{ idea: Idea }>(`/api/v1/ideas/${ideaId}/decision`, { method: 'POST', body }),

  changeTeam: async (task, team) =>
    unwrap(await request<{ task: Task }>(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH', body: { expected_version: task.version, team },
    }), 'task'),

  createTask: async (projectId, body) =>
    unwrap(
      await request<{ task: Task }>(`/api/v1/projects/${projectId}/tasks`, {
        method: 'POST',
        body,
      }),
      'task',
    ),

  getTask: async (taskId) =>
    unwrap(await request<{ task: Task }>(`/api/v1/tasks/${taskId}`), 'task'),

  runTaskCommand: async (taskId, body) =>
    unwrap(
      await request<{ task: Task }>(`/api/v1/tasks/${taskId}/commands`, {
        method: 'POST',
        body,
      }),
      'task',
    ),

  createSpecRevision: async (taskId, body) =>
    unwrap(
      await request<{ spec_revision: SpecRevision }>(
        `/api/v1/tasks/${taskId}/spec-revisions`,
        { method: 'POST', body },
      ),
      'spec_revision',
    ),

  listSpecRevisions: async (taskId) =>
    unwrap(
      await request<{ spec_revisions: SpecRevision[] }>(
        `/api/v1/tasks/${taskId}/spec-revisions`,
      ),
      'spec_revisions',
    ),

  decideSpecRevision: async (taskId, revisionId, body) => unwrap(
    await request<{ task: Task }>(`/api/v1/tasks/${taskId}/spec-revisions/${revisionId}/decision`,
      { method: 'POST', body }), 'task',
  ),

  listTaskEvents: async (taskId) =>
    unwrap(
      await request<{ events: TaskEvent[] }>(`/api/v1/tasks/${taskId}/events`),
      'events',
    ),

  getPolicyDecision: (taskId, action) =>
    request<PolicyDecision>(
      `/api/v1/tasks/${taskId}/policy-decisions?action=${encodeURIComponent(action)}`,
    ),

  acceptTaskResult: (taskId, body) =>
    request<unknown>(`/api/v1/tasks/${taskId}/result-acceptance`, { method: 'POST', body }),
  getReviewPackage: (taskId, submissionId) =>
    request<{ markdown: string }>(`/api/v1/tasks/${taskId}/submissions/${submissionId}/review-package`),
  createSubmission: async (taskId, body) =>
    unwrap(
      await request<{ submission: Submission }>(
        `/api/v1/tasks/${taskId}/submissions`,
        { method: 'POST', body },
      ),
      'submission',
    ),

  listTaskSubmissions: async (taskId) =>
    unwrap(
      await request<{ submissions: Submission[] }>(
        `/api/v1/tasks/${taskId}/submissions`,
      ),
      'submissions',
    ),

  createReview: async (taskId, body) =>
    unwrap(
      await request<{ review: Review }>(`/api/v1/tasks/${taskId}/reviews`, {
        method: 'POST',
        body,
      }),
      'review',
    ),

  createApproval: async (taskId, body) =>
    unwrap(
      await request<{ approval: Approval }>(
        `/api/v1/tasks/${taskId}/approvals`,
        { method: 'POST', body },
      ),
      'approval',
    ),

  verifyCiEvidence: async (taskId, submissionId, key) =>
    unwrap(
      await request<{ evidence: Evidence }>(
        `/api/v1/tasks/${taskId}/submissions/${submissionId}/ci-evidence?criterion=${encodeURIComponent(key)}`,
        { method: 'POST' },
      ), 'evidence',
    ),

  createEvidence: async (taskId, body) =>
    unwrap(
      await request<{ evidence: Evidence }>(`/api/v1/tasks/${taskId}/evidence`, {
        method: 'POST',
        body,
      }),
      'evidence',
    ),

  listDiscussions: async (projectId) =>
    unwrap(
      await request<{ discussions: Discussion[] }>(
        `/api/v1/projects/${projectId}/discussions`,
      ),
      'discussions',
    ),

  createDiscussion: async (projectId, body) =>
    unwrap(
      await request<{ discussion: Discussion }>(
        `/api/v1/projects/${projectId}/discussions`,
        { method: 'POST', body },
      ),
      'discussion',
    ),

  getDiscussion: async (discussionId) =>
    unwrap(
      await request<{ discussion: Discussion }>(
        `/api/v1/discussions/${discussionId}`,
      ),
      'discussion',
    ),

  patchDiscussion: async (discussionId, body) =>
    unwrap(
      await request<{ discussion: Discussion }>(
        `/api/v1/discussions/${discussionId}`,
        { method: 'PATCH', body },
      ),
      'discussion',
    ),

  listMessages: async (discussionId) =>
    unwrap(
      await request<{ messages: Message[] }>(
        `/api/v1/discussions/${discussionId}/messages`,
      ),
      'messages',
    ),

  createMessage: async (discussionId, body) =>
    unwrap(
      await request<{ message: Message }>(
        `/api/v1/discussions/${discussionId}/messages`,
        { method: 'POST', body },
      ),
      'message',
    ),

  editMessage: async (messageId, body) =>
    unwrap(
      await request<{ message: Message }>(`/api/v1/messages/${messageId}`, {
        method: 'PATCH',
        body,
      }),
      'message',
    ),

  listMessageRevisions: async (messageId) =>
    unwrap(
      await request<{ revisions: MessageRevision[] }>(
        `/api/v1/messages/${messageId}/revisions`,
      ),
      'revisions',
    ),

  listProposals: async (discussionId) =>
    unwrap(
      await request<{ proposals: Proposal[] }>(
        `/api/v1/discussions/${discussionId}/proposals`,
      ),
      'proposals',
    ),

  createProposal: async (discussionId, body) =>
    unwrap(
      await request<{ proposal: Proposal }>(
        `/api/v1/discussions/${discussionId}/proposals`,
        { method: 'POST', body },
      ),
      'proposal',
    ),

  decideProposal: async (proposalId, body) =>
    unwrap(
      await request<{ decision: Decision }>(
        `/api/v1/proposals/${proposalId}/decisions`,
        { method: 'POST', body },
      ),
      'decision',
    ),

  listDocuments: async (projectId, params) => {
    const search = new URLSearchParams();
    if (params?.query) {
      search.set('query', params.query);
    }
    if (params?.category) {
      search.set('category', params.category);
    }
    if (params?.status) {
      search.set('status', params.status);
    }
    for (const tag of params?.tags ?? []) {
      search.append('tag', tag);
    }
    const suffix = search.toString();
    return unwrap(
      await request<{ documents: ProjectDocument[] }>(
        `/api/v1/projects/${projectId}/documents${suffix ? `?${suffix}` : ''}`,
      ),
      'documents',
    );
  },

  uploadDocument: (projectId, body) =>
    request<DocumentUploadResult>(
      `/api/v1/projects/${projectId}/documents`,
      { method: 'POST', body },
    ),

  importDocuments: (projectId, body = {}) =>
    request<DocumentImportResult>(
      `/api/v1/projects/${projectId}/documents/import`,
      { method: 'POST', body },
    ),

  getDocument: async (documentId) =>
    unwrap(
      await request<{ document: ProjectDocument }>(
        `/api/v1/documents/${documentId}`,
      ),
      'document',
    ),

  listDocumentRevisions: async (documentId) =>
    unwrap(
      await request<{ revisions: DocumentRevisionSummary[] }>(
        `/api/v1/documents/${documentId}/revisions`,
      ),
      'revisions',
    ),

  updateDocument: (documentId, body) =>
    request<DocumentUpdateResult>(`/api/v1/documents/${documentId}`, {
      method: 'PATCH',
      body,
    }),

  approveDocument: (documentId, body) =>
    request<DocumentStatusResult>(
      `/api/v1/documents/${documentId}/approve`,
      { method: 'POST', body },
    ),

  archiveDocument: (documentId, body) =>
    request<DocumentStatusResult>(
      `/api/v1/documents/${documentId}/archive`,
      { method: 'POST', body },
    ),

  restoreDocumentRevision: (documentId, revisionNumber, body) =>
    request<DocumentRestoreResult>(
      `/api/v1/documents/${documentId}/revisions/${revisionNumber}/restore`,
      { method: 'POST', body },
    ),

  getDocumentRevision: async (documentId, revisionNumber) =>
    unwrap(
      await request<{ revision: DocumentRevisionDetail }>(
        `/api/v1/documents/${documentId}/revisions/${revisionNumber}`,
      ),
      'revision',
    ),

  listDiscussionRuns: async (discussionId) =>
    unwrap(
      await request<{ runs: ColleagueRun[] }>(
        `/api/v1/discussions/${discussionId}/runs`,
      ),
      'runs',
    ),

  getRun: (runId) => request<ColleagueRunDetail>(`/api/v1/runs/${runId}`),

  listTaskProposals: async (projectId, status) => {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return unwrap(
      await request<{ proposals: TaskProposal[] }>(
        `/api/v1/projects/${projectId}/task-proposals${query}`,
      ),
      'proposals',
    );
  },

  approveTaskProposal: (proposalId) =>
    request<TaskProposalDecisionResult>(
      `/api/v1/task-proposals/${proposalId}/approve`,
      { method: 'POST' },
    ),

  rejectTaskProposal: (proposalId) =>
    request<TaskProposalDecisionResult>(
      `/api/v1/task-proposals/${proposalId}/reject`,
      { method: 'POST' },
    ),

  listVotes: (taskId) =>
    request<VoteList>(`/api/v1/tasks/${taskId}/votes`),

  castVote: (taskId, weight = 1) =>
    request<VoteResult>(`/api/v1/tasks/${taskId}/votes`, {
      method: 'POST',
      body: { weight },
    }),

  removeVote: async (taskId) => {
    await request(`/api/v1/tasks/${taskId}/votes`, { method: 'DELETE' });
  },

  listParticipants: async () =>
    unwrap(
      await request<{ participants: Participant[] }>('/api/v1/participants'),
      'participants',
    ),

  listProjectMembers: async (projectId) =>
    unwrap(
      await request<{ members: ProjectMember[] }>(
        `/api/v1/projects/${projectId}/members`,
      ),
      'members',
    ),

  setFunctions: async (projectId, members, updated) => {
    const matrix = (list: ProjectMember[]) => Object.fromEntries(list.map(m => [m.participant_id, m.functions ?? []]));
    return (await request<{members: ProjectMember[]}>(`/api/v1/projects/${projectId}/functions`, {
      method: 'PUT', body: {expected: matrix(members), functions: matrix(updated)},
    })).members;
  },
  saveProjectTeam: (projectId, body) => request(`/api/v1/projects/${projectId}/team`, {
    method: 'PUT', body,
  }),

  addProjectMember: async (projectId, participantId, role, options) =>
    unwrap(
      await request<{ member: ProjectMember }>(
        `/api/v1/projects/${projectId}/members`,
        { method: 'POST', body: { participant_id: participantId, role, ...options } },
      ),
      'member',
    ),

  removeProjectMember: async (projectId, participantId) => {
    await request(
      `/api/v1/projects/${projectId}/members/${participantId}`,
      { method: 'DELETE' },
    );
  },

  createInvitation: (body) =>
    request<Invitation>('/api/v1/invitations', { method: 'POST', body }),

  acceptInvitation: (invitationId, body) =>
    request<InvitationAcceptResult>(
      `/api/v1/invitations/${encodeURIComponent(invitationId)}/accept`,
      { method: 'POST', body },
    ),

  acceptInvitationTotp: (invitationId, body) =>
    request<InvitationAcceptSuccess>(
      `/api/v1/invitations/${encodeURIComponent(invitationId)}/accept/totp`,
      { method: 'POST', body },
    ),

  listModelProviders: async () =>
    unwrap(
      await request<{ providers: ModelProvider[] }>('/api/v1/model-providers'),
      'providers',
    ),

  createModelProvider: async (body) =>
    unwrap(
      await request<{ provider: ModelProvider }>('/api/v1/model-providers', {
        method: 'POST',
        body,
      }),
      'provider',
    ),

  patchModelProvider: async (providerId, body) =>
    unwrap(
      await request<{ provider: ModelProvider }>(
        `/api/v1/model-providers/${providerId}`,
        { method: 'PATCH', body },
      ),
      'provider',
    ),

  deleteModelProvider: (providerId) =>
    request<void>(`/api/v1/model-providers/${providerId}`, {
      method: 'DELETE',
    }),

  testModelProvider: (providerId) =>
    request<ModelProviderTestResult>(
      `/api/v1/model-providers/${providerId}/test`,
      { method: 'POST' },
    ),

  testModelProviderDraft: (body) =>
    request<ModelProviderTestResult>('/api/v1/model-providers/test', {
      method: 'POST',
      body,
    }),

  refreshProviderModels: (providerId) =>
    request<ModelProviderRefreshResult>(
      `/api/v1/model-providers/${providerId}/refresh-models`,
      { method: 'POST' },
    ),

  listModelConfigs: async () =>
    unwrap(
      await request<{ configs: ModelConfig[] }>('/api/v1/model-configs'),
      'configs',
    ),

  createModelConfig: async (body) =>
    unwrap(
      await request<{ config: ModelConfig }>('/api/v1/model-configs', {
        method: 'POST',
        body,
      }),
      'config',
    ),

  patchModelConfig: async (configId, body) =>
    unwrap(
      await request<{ config: ModelConfig }>(
        `/api/v1/model-configs/${configId}`,
        { method: 'PATCH', body },
      ),
      'config',
    ),

  deleteModelConfig: async (configId) => {
    await request(`/api/v1/model-configs/${configId}`, { method: 'DELETE' });
  },

  checkModelConfig: (configId) =>
    request<ModelConfigCheckResult>(
      `/api/v1/model-configs/${configId}/check`,
      { method: 'POST' },
    ),

  listJobs: async (limit = 20) =>
    unwrap(await request<{ jobs: Job[] }>(`/api/v1/jobs?limit=${limit}`), 'jobs'),

  listColleagues: async () =>
    unwrap(
      await request<{ colleagues: Colleague[] }>('/api/v1/colleagues'),
      'colleagues',
    ),

  listProjectColleagues: async (projectId) =>
    unwrap(
      await request<{ colleagues: ProjectColleagueCatalogEntry[] }>(
        `/api/v1/projects/${projectId}/colleague-catalog`,
      ),
      'colleagues',
    ),

  getColleague: async (colleagueId) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}`,
      ),
      'colleague',
    ),

  listColleagueRevisions: async (colleagueId) =>
    unwrap(
      await request<{ revisions: ColleagueRevision[] }>(
        `/api/v1/colleagues/${colleagueId}/revisions`,
      ),
      'revisions',
    ),

  createColleague: async (body) =>
    unwrap(
      await request<{ colleague: Colleague }>('/api/v1/colleagues', {
        method: 'POST',
        body,
      }),
      'colleague',
    ),

  updateColleague: async (colleagueId, body) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}`,
        { method: 'PATCH', body },
      ),
      'colleague',
    ),

  getColleagueStats: async (colleagueId) =>
    unwrap(
      await request<{ stats: ColleagueStats }>(
        `/api/v1/colleagues/${colleagueId}/stats`,
      ),
      'stats',
    ),

  addColleagueRevision: async (colleagueId, body) =>
    unwrap(
      await request<{ revision: ColleagueRevision }>(
        `/api/v1/colleagues/${colleagueId}/revisions`,
        { method: 'POST', body },
      ),
      'revision',
    ),

  disableColleague: async (colleagueId) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}/disable`,
        { method: 'POST' },
      ),
      'colleague',
    ),

  enableColleague: async (colleagueId) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}/enable`,
        { method: 'POST' },
      ),
      'colleague',
    ),

  archiveColleague: async (colleagueId) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}/archive`,
        { method: 'POST' },
      ),
      'colleague',
    ),

  restoreColleague: async (colleagueId) =>
    unwrap(
      await request<{ colleague: Colleague }>(
        `/api/v1/colleagues/${colleagueId}/restore`,
        { method: 'POST' },
      ),
      'colleague',
    ),

  checkColleagueHandle: (handle) =>
    request<ColleagueHandleAvailability>(
      `/api/v1/colleagues/handle-availability?handle=${encodeURIComponent(handle)}`,
    ),

  repairColleagueParticipants: () =>
    request<ColleagueRepairResult>(
      '/api/v1/colleagues/participants/repair',
      { method: 'POST' },
    ),

  completeColleague: (colleagueId, body) =>
    request<CompleteResult>(`/api/v1/colleagues/${colleagueId}/complete`, {
      method: 'POST',
      body,
    }),

  // Сервер поддерживает фильтр project_id (gateway.py /model-runs): статистика
  // проекта не должна собираться по первым N глобальным прогонам (CR-07).
  listModelRuns: async (limit = 20, offset = 0, projectId?: string | null) =>
    request<ModelRunsPage>(
      `/api/v1/model-runs?limit=${limit}&offset=${offset}${
        projectId ? `&project_id=${encodeURIComponent(projectId)}` : ''
      }`,
    ),

  getModelRun: async (runId) =>
    unwrap(
      await request<{ run: ModelRun }>(`/api/v1/model-runs/${runId}`),
      'run',
    ),

  getInstallationBudget: async () =>
    unwrap(
      await request<{ budget: ModelBudget | null }>('/api/v1/budget'),
      'budget',
    ),

  putInstallationBudget: async (body) =>
    unwrap(
      await request<{ budget: ModelBudget }>('/api/v1/budget', {
        method: 'PUT',
        body,
      }),
      'budget',
    ),

  totpEnable: () =>
    request<TotpEnableResponse>('/api/v1/auth/totp/enable', {
      method: 'POST',
    }),

  totpVerify: (code) =>
    request<TotpVerifyResponse>('/api/v1/auth/totp/verify', {
      method: 'POST',
      body: { code },
    }),

  totpDisable: (password) =>
    request<TotpDisableResponse>('/api/v1/auth/totp/disable', {
      method: 'POST',
      body: { password },
    }),

  getStopState: async () =>
    unwrap(
      await request<{ stop_state: StopState }>('/api/v1/admin/stop-state'),
      'stop_state',
    ),

  stop: async (body) =>
    unwrap(
      await request<{ stop_state: StopState }>('/api/v1/admin/stop', {
        method: 'POST',
        body,
      }),
      'stop_state',
    ),

  resume: async (body) =>
    unwrap(
      await request<{ stop_state: StopState }>('/api/v1/admin/resume', {
        method: 'POST',
        body,
      }),
      'stop_state',
    ),

  getRepository: async (projectId) =>
    unwrap(
      await request<{ repository: RepositoryBinding | null }>(
        `/api/v1/projects/${projectId}/repository`,
      ),
      'repository',
    ),

  putRepository: async (projectId, body) =>
    unwrap(
      await request<{ repository: RepositoryBinding }>(
        `/api/v1/projects/${projectId}/repository`,
        { method: 'PUT', body },
      ),
      'repository',
    ),

  testRepository: (projectId) =>
    request<RepositoryTestResult>(
      `/api/v1/projects/${projectId}/repository/test`,
      { method: 'POST' },
    ),

  tokenOptions: (projectId) =>
    request<TokenOptions>(`/api/v1/projects/${projectId}/token-options`),

  listProjectTokens: async (projectId) =>
    unwrap(
      await request<ProjectTokenList>(`/api/v1/projects/${projectId}/tokens`),
      'tokens',
    ),

  createProjectToken: (projectId, body) =>
    request<ProjectTokenCreated>(`/api/v1/projects/${projectId}/tokens`, {
      method: 'POST',
      body,
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  revokeProjectToken: async (projectId, tokenId) =>
    unwrap(
      await request<{ token: ProjectToken }>(
        `/api/v1/projects/${projectId}/tokens/${tokenId}`,
        { method: 'DELETE' },
      ),
      'token',
    ),

  compareSubmission: (taskId, submissionId) =>
    request<SubmissionComparison>(
      `/api/v1/tasks/${taskId}/submissions/${submissionId}/comparison`,
      { method: 'POST' },
    ),

  verifyGit: (projectId, body) =>
    request<GitVerifyResult>(
      `/api/v1/projects/${projectId}/git/verify`,
      { method: 'POST', body },
    ),

  getPublication: async (taskId) =>
    unwrap(
      await request<{ publication: Publication | null }>(
        `/api/v1/tasks/${taskId}/publication`,
      ),
      'publication',
    ),

  confirmPublication: (taskId, body) =>
    request<PublicationResult>(`/api/v1/tasks/${taskId}/publication`, {
      method: 'POST',
      body,
    }),

  recheckPublication: (taskId, body) =>
    request<PublicationRecheckResult>(
      `/api/v1/tasks/${taskId}/publication/recheck`,
      { method: 'POST', body },
    ),

  secretaryChat: {
    key: newIdempotencyKey,
    read: (projectId, before) =>
      request<SecretaryChannel>(
        `/api/v1/projects/${projectId}/secretary/channel${
          before === undefined ? '' : `?before=${before}`
        }`,
      ),
    send: (projectId, body, key) =>
      request<{ message: SecretaryMessage; turns: SecretaryTurn[] }>(
        `/api/v1/projects/${projectId}/secretary/channel/messages`,
        { method: 'POST', body, headers: { 'Idempotency-Key': key } },
      ),
    stop: (projectId, runId, generation) =>
      request<SecretaryTurn>(
        `/api/v1/projects/${projectId}/secretary/channel/turns/${runId}/stop`,
        { method: 'POST', body: { generation } },
      ),
  },

  knowledgeProposals: {
    list: (projectId) =>
      request<{ proposals: KnowledgeProposal[] }>(
        `/api/v1/projects/${projectId}/secretary/channel/proposals`,
      ),
    get: (proposalId) =>
      request<{ proposal: KnowledgeProposalDetail }>(
        `/api/v1/proposals/${proposalId}`,
      ),
    decide: (proposalId, body) =>
      request<{ decision: Decision; proposal: KnowledgeProposal }>(
        `/api/v1/proposals/${proposalId}/decisions`,
        { method: 'POST', body },
      ),
    defer: (proposalId, body) =>
      request<{ proposal: KnowledgeProposal }>(
        `/api/v1/proposals/${proposalId}/defer`,
        { method: 'POST', body },
      ),
    reopen: (proposalId, body) =>
      request<{ proposal: KnowledgeProposal }>(
        `/api/v1/proposals/${proposalId}/reopen`,
        { method: 'POST', body },
      ),
  },
};


/** State of a device-code sign-in attempt (RFC 8628) as the server reports it. */
export type ChatPlanLoginState =
  | 'pending'
  | 'authorized'
  | 'denied'
  | 'expired'
  | 'cancelled'
  | 'failed';

export interface ChatPlanStatus {
  needs_login?: boolean;
  enabled: boolean;
  connected: boolean;
  provider_id: string | null;
  participant_id: string | null;
  revision: string | null;
  reason: string | null;
  model: string | null;
  /** Account address shown only for a live binding (never cached). */
  account_email: string | null;
  plan_type: string | null;
}

export interface ChatPlanStartResponse {
  operation_id: string;
  user_code: string;
  verification_url: string;
  interval: number;
  expires_in: number;
}

export interface ChatPlanPollResponse {
  state: ChatPlanLoginState;
  user_code?: string;
  remaining_s: number;
  interval: number;
  error?: string | null;
}

export interface ChatPlanModelsResponse {
  models: string[];
  names: Record<string, string>;
}

export interface ChatPlanActionResult {
  connected?: boolean;
  revocation_pending?: boolean;
  model?: string;
}

export type ChatPlanAction =
  | 'status'
  | 'start'
  | 'poll'
  | 'cancel'
  | 'models'
  | 'select'
  | 'disconnect';

/**
 * Device-code sign-in requests: the server shows a one-time code, the owner
 * approves it in any browser, the server polls the provider for the result.
 * `models` takes the operation in the query; `poll`/`cancel` take `{operation_id}`.
 */
export function chatPlanRequest<T>(
  projectId: string,
  action: ChatPlanAction,
  body?: unknown,
  operation?: string,
) {
  const query = operation ? '?operation_id=' + encodeURIComponent(operation) : '';
  return request<T>(`/api/v1/projects/${projectId}/chatgpt/${action}${query}`, {
    method: 'POST',
    body,
  });
}

export function accountRequest<T>(
  accountId: string,
  action: 'status' | 'start' | 'poll' | 'cancel' | 'finish' | 'disconnect',
  body?: unknown,
) {
  return request<T>(`/api/v1/model-accounts/${accountId}/${action}`, { method: 'POST', body });
}

export interface LogItem {
  id: string;
  source: string;
  at: string;
  project: string | null;
  operation: string;
  stage: string;
  outcome: string;
  code: string | null;
  data: Record<string, string | number | boolean>;
}

export function loadLogs(params: URLSearchParams) {
  return request<{items: LogItem[]; cursor: string | null}>('/api/v1/logs?' + params);
}

export async function exportLogs(params: URLSearchParams, format: 'json' | 'csv') {
  const response = await fetch(API_BASE + '/api/v1/logs/export?format=' + format, {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken ?? '' },
    body: JSON.stringify(Object.fromEntries(params)),
  });
  if (!response.ok) throw await toApiError(response);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = 'AppTrek-logs.' + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return { count: response.headers.get('X-Export-Count'), truncated: response.headers.get('X-Export-Truncated') === 'true' };
}


type Transfer = { previous: string | null; candidate: string; version: number };
export const assignSecretary = (body: Transfer) =>
  request<{colleague: Colleague}>('/api/v1/roles/secretary', {method:'PUT', body});
export const assignLead = (id: string, body: Transfer) =>
  request<{project: Project}>(`/api/v1/projects/${id}/lead`, {method:'PUT', body});
export const leadCommand = (id: string, version: number, args: Record<string, unknown>) =>
  request<{task:{number:number;version:number}}>(`/api/v1/projects/${id}/lead/commands?version=${version}`,
    {method:'POST', body:{...args,project_id:id}});

export const linkIdentity = (id: string) =>
  request<{participant_id:string}>(`/api/v1/colleagues/${id}/participant`,{method:'POST'});
