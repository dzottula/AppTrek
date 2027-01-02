import { vi } from 'vitest';
import type { AppTrekApiClient } from './api/client';
import { ApiError } from './api/client';
import type {
  Colleague,
  ColleagueRevision,
  Idea,
  Job,
  KnowledgeProposal,
  MeResponse,
  ModelBudget,
  ModelConfig,
  ModelProvider,
  ModelRun,
  Participant,
  Project,
  ProjectDocument,
  Publication,
  ProjectToken,
  RepositoryBinding,
  SecretaryChannel,
  SecretaryMessage,
  SecretaryTurn,
  Task,
  TaskEvent,
  TaskProposal,
} from './api/types';

export function makeRepository(
  overrides: Partial<RepositoryBinding> = {},
): RepositoryBinding {
  return {
    id: 'repo1',
    project_id: 'p1',
    provider: 'github',
    owner: 'acme',
    name: 'widgets',
    base_branch: 'main',
    api_base_url: 'https://api.github.com',
    is_enabled: true,
    token: '***',
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makePublication(
  overrides: Partial<Publication> = {},
): Publication {
  return {
    id: 'pub1',
    project_id: 'p1',
    task_id: 't1',
    submission_id: 'sub1',
    branch: 'task/1',
    head_sha: 'a'.repeat(40),
    reviewed_head_sha: 'a'.repeat(40),
    repo_full_name: 'acme/widgets',
    base_branch: 'main',
    base_branch_snapshot: 'main',
    merged_sha: 'a'.repeat(40),
    base_sha_at_create: 'a'.repeat(40),
    base_sha_at_confirm: 'a'.repeat(40),
    ancestry_proof: { kind: 'identical' },
    deadline_at: '2026-01-02T00:00:00+00:00',
    reason: null,
    confirmed_at: '2026-01-01T00:00:00+00:00',
    confirmed_by: testParticipant.id,
    method: 'github_confirmed',
    checks_state: 'success',
    checks_alternative_evidence: null,
    state: 'confirmed',
    reconcile_attempts: 0,
    reconcile_error: null,
    last_reconcile_at: null,
    ...overrides,
  };
}

export function makeToken(overrides: Partial<ProjectToken> = {}): ProjectToken {
  return {
    id: 'tok1',
    project_id: 'p1',
    assignment_id: null,
    name: 'ci-runner',
    scopes: ['assignment:read', 'submission:write'],
    created_at: '2026-01-01T00:00:00+00:00',
    last_used_at: null,
    expires_at: '2099-01-01T00:00:00+00:00',
    revoked_at: null,
    ...overrides,
  };
}

export const testParticipant: Participant = {
  id: '11111111-1111-1111-1111-111111111111',
  handle: 'owner',
  kind: 'human',
  display_name: 'Owner',
  archived: false,
  colleague_id: null,
};

export const testMe: MeResponse = {
  participant: testParticipant,
  auth: 'session',
  totp_enabled: false,
  memberships: [
    { scope_kind: 'project', scope_id: 'p1', role: 'owner' },
  ],
};

export function makeProject(overrides: Partial<Project> = {}): Project {  return {
    id: 'p1',
    slug: 'alpha',
    name: 'Alpha',
    description: null,
    owner_participant_id: testParticipant.id,
    status: 'active',
    version: 1,
    archived: false,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeSecretaryMessage(
  overrides: Partial<SecretaryMessage> = {},
): SecretaryMessage {
  return {
    id: 'sm1',
    discussion_id: 'sd1',
    number: 1,
    author_participant_id: testParticipant.id,
    author_name: 'Owner',
    body: 'Сообщение владельца',
    created_at: '2026-12-29T10:00:00Z',
    meta: null,
    ...overrides,
  };
}

export function makeSecretaryTurn(
  overrides: Partial<SecretaryTurn> = {},
): SecretaryTurn {
  return {
    id: 'sturn1',
    target: 'secretary',
    generation: 'g1',
    status: 'queued',
    reason: null,
    can_resume: false,
    stop_requested: false,
    proposals_created: 0,
    usage: null,
    ...overrides,
  };
}

/** KNOW-04: канал Даши — владелец пишет, лид и владелец читают. */
export function makeSecretaryChannel(
  overrides: Partial<SecretaryChannel> = {},
): SecretaryChannel {
  return {
    id: 'sd1',
    kind: 'secretary',
    title: 'Project knowledge assistant',
    owner: true,
    is_lead: false,
    active: true,
    lead_version: 1,
    lead_id: null,
    participants: {
      owner: {
        target: 'owner',
        participant_id: testParticipant.id,
        name: 'Owner',
        kind: 'human',
        available: true,
        reason: null,
      },
      lead: {
        target: 'lead',
        participant_id: null,
        name: null,
        kind: null,
        available: false,
        reason: 'lead_missing',
      },
      secretary: {
        target: 'secretary',
        participant_id: 'sec-part',
        name: 'Даша',
        kind: 'internal',
        available: true,
        reason: null,
      },
    },
    messages: [],
    before: null,
    turns: [],
    ...overrides,
  };
}

/** KNOW-04 (этап 2): v2-предложение Даши с предметом document_change v2. */
export function makeKnowledgeProposal(
  overrides: Partial<KnowledgeProposal> = {},
): KnowledgeProposal {
  return {
    id: 'kp1',
    discussion_id: 'sd1',
    message_id: 'sm2',
    title: 'Актуализировать Readme',
    body: 'Summary of the proposed change',
    status: 'open',
    created_by: 'sec-part',
    created_at: '2026-12-29T10:05:00Z',
    decided_at: null,
    document_change: {
      v: 2,
    },
    knowledge: {
      v: 2,
      action: 'update_content',
      project: 'p1',
      target: {
        key: 'docs/readme.md',
        document_id: 'doc1',
        base_revision_id: 'dr1',
        expected_row_version: 1,
      },
      title: null,
      metadata: null,
      links: [],
      rationale: 'Решение K-7 изменило правило.',
      sources: [
        { type: 'document', accessible: true, label: 'Readme', key: 'docs/readme.md' },
        { type: 'discussion', accessible: false, id_tail: 'abcd1234' },
      ],
      digest: 'd'.repeat(64),
      version: 1,
    },
    ...overrides,
  };
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    project_id: 'p1',
    number: 1,
    title: 'Task one',
    description: null,
    state: 'idea',
    risk: 'low',
    autonomy: 'a1',
    formality: 'l1',
    assignee_participant_id: null,
    version: 1,
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    done_at: null,
    archived_at: null,
    archived: false,
    ...overrides,
  };
}

export function makeIdea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea1',
    project_id: 'p1',
    number: 1,
    title: 'Idea one',
    description: null,
    category: null,
    status: 'new',
    author_id: testParticipant.id,
    author_name: 'Owner',
    linked_task_id: null,
    decision_note: null,
    decided_by: null,
    decided_by_name: null,
    decided_at: null,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    version: 1,
    messages_count: 0,
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: 'e1',
    task_id: 't1',
    from_state: 'idea',
    to_state: 'planned',
    command: 'plan',
    actor_participant_id: testParticipant.id,
    at: '2026-01-01T00:00:00+00:00',
    reason: null,
    version_before: 1,
    version_after: 2,
    ...overrides,
  };
}

export function unauthorized(): ApiError {
  return new ApiError(401, 'http_401', 'authentication required');
}

export function makeApi(
  overrides: Partial<AppTrekApiClient> = {},
): AppTrekApiClient {
  return {
    getHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
    getReady: vi.fn().mockResolvedValue({ status: 'ready', database: 'ok' }),
    getVersion: vi
      .fn()
      .mockResolvedValue({ name: 'AppTrek', version: '9.9.9', environment: 'test' }),
    bootstrap: vi.fn().mockResolvedValue(testParticipant),
    login: vi.fn().mockResolvedValue({
      totp_required: false,
      csrf_token: 'csrf-test',
      participant: testParticipant,
    }),
    loginTotp: vi.fn().mockResolvedValue({
      totp_required: false,
      csrf_token: 'csrf-test',
      participant: testParticipant,
    }),
    logout: vi.fn().mockResolvedValue(undefined),
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    revokeSession: vi.fn().mockResolvedValue(undefined),
    changePassword: vi.fn().mockResolvedValue(undefined),
    getMe: vi.fn().mockResolvedValue(testMe),
    listProjects: vi.fn().mockResolvedValue([]),
    getProject: vi.fn().mockResolvedValue(makeProject()),
    saveManagement: vi.fn(),
    sendStrategyMessage: vi.fn().mockResolvedValue({ message: {}, turns: [] }),
  controlStrategyTurn: vi.fn(),
  decideManagementProposal: vi.fn(),
  acceptTaskResult: vi.fn(),
  getReviewPackage: vi.fn(),
  getAssignmentPackage: vi.fn(),
  confirmAssignmentDelivery: vi.fn(),
  getStrategyChannel: vi.fn().mockResolvedValue({
    id: null, owner: true, active: true, lead_version: 1, advisor_version: 0,
    lead_id: null, advisor_id: null,
    participants: {
      lead: { target: 'lead', participant_id: null, name: null, available: false, reason: 'lead_missing' },
      advisor: { target: 'advisor', participant_id: null, name: null, available: false, reason: 'advisor_missing' },
    },
    messages: [], before: null, turns: [],
  }),
  secretaryChat: {
    key: () => 'test-idempotency-key',
    read: vi.fn().mockResolvedValue(makeSecretaryChannel()),
    send: vi.fn().mockResolvedValue({
      message: makeSecretaryMessage(),
      turns: [],
    }),
    stop: vi.fn().mockResolvedValue(makeSecretaryTurn({ stop_requested: true })),
  },
  knowledgeProposals: {
    list: vi.fn().mockResolvedValue({ proposals: [] }),
    get: vi.fn().mockResolvedValue({ proposal: makeKnowledgeProposal() }),
    decide: vi.fn().mockResolvedValue({
      decision: {
        id: 'kdec1', proposal_id: 'kp1', decision: 'accept' as const,
        rationale: 'ok', decided_by: testParticipant.id,
        created_at: '2026-12-29T10:06:00Z',
      },
      proposal: makeKnowledgeProposal({ status: 'accepted' }),
    }),
    defer: vi.fn().mockResolvedValue({
      proposal: makeKnowledgeProposal({ status: 'deferred' }),
    }),
    reopen: vi.fn().mockResolvedValue({
      proposal: makeKnowledgeProposal({ status: 'open' }),
    }),
  },
  createProject: vi.fn().mockResolvedValue(makeProject()),
    archiveProject: vi
      .fn()
      .mockResolvedValue(makeProject({ archived: true, status: 'archived' })),
    getProjectBudget: vi.fn().mockResolvedValue(null),
    putProjectBudget: vi.fn().mockResolvedValue(makeProjectBudget()),
    listTasks: vi.fn().mockResolvedValue([]),
    listIdeas: vi.fn().mockResolvedValue({ ideas: [], total: 0 }),
    createIdea: vi.fn().mockResolvedValue({ idea: makeIdea() }),
    getIdea: vi.fn().mockResolvedValue({ idea: makeIdea(), messages: [], decisions: [] }),
    updateIdea: vi.fn().mockResolvedValue({ idea: makeIdea() }),
    addIdeaMessage: vi.fn().mockResolvedValue({
      message: {
        id: 'm1', idea_id: 'idea1', author_id: testParticipant.id,
        author_name: 'Owner', body: 'msg', created_at: '2026-01-01T00:00:00+00:00',
      },
    }),
    decideIdea: vi.fn().mockResolvedValue({ idea: makeIdea({ status: 'accepted' }) }),
    getTaskStructure: vi.fn().mockResolvedValue({
      directions: [], tasks: [], plan: null, unassigned: { total: 0, done: 0, in_progress: 0, blocked: 0 },
    }),
    getProjectActivity: vi.fn().mockResolvedValue({ events: [] }),
    getTaskExecution: vi.fn().mockResolvedValue({
      state: 'unassigned', assignment_id: null, blockers: [], blocked_by: [], claimed_at: null, runs: [],
    }),
    resolveAssignmentBlocker: vi.fn(),
    createDirection: vi.fn(),
    updateDirection: vi.fn(),
    moveTask: vi.fn(),
    changeTaskLink: vi.fn(),
    setFunctions: vi.fn(),
    saveProjectTeam: vi.fn(),
    changeTeam: vi.fn().mockResolvedValue(makeTask()),
    createTask: vi.fn().mockResolvedValue(makeTask()),
    getTask: vi.fn().mockResolvedValue(makeTask()),
    runTaskCommand: vi.fn().mockResolvedValue(makeTask()),
    createSpecRevision: vi.fn().mockResolvedValue({
      id: 's1',
      task_id: 't1',
      number: 1,
      body: 'spec',
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    listSpecRevisions: vi.fn().mockResolvedValue([]),
    decideSpecRevision: vi.fn(),
    listTaskEvents: vi.fn().mockResolvedValue([]),
    getPolicyDecision: vi.fn().mockResolvedValue({
      decision: 'allow',
      reason_code: 'allowed',
      reasons: [],
    }),
    createSubmission: vi.fn().mockResolvedValue({
      id: 'sub1',
      task_id: 't1',
      run_id: 'run1',
      spec_revision_id: 's1',
      summary: 'done',
      payload: {},
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    listTaskSubmissions: vi.fn().mockResolvedValue([]),
    createReview: vi.fn().mockResolvedValue({
      id: 'rev1',
      submission_id: 'sub1',
      reviewer_participant_id: testParticipant.id,
      verdict: 'approve',
      comment: null,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    createApproval: vi.fn().mockResolvedValue({
      id: 'app1',
      task_id: 't1',
      kind: 'risk',
      approver_participant_id: testParticipant.id,
      decision: 'approve',
      comment: null,
      created_at: '2026-01-01T00:00:00+00:00',
      invalidated_at: null,
    }),
    verifyCiEvidence: vi.fn(),
    createEvidence: vi.fn().mockResolvedValue({
      id: 'ev1',
      task_id: 't1',
      kind: 'link',
      uri_or_text: 'https://example.test',
      hash: null,
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    listDiscussions: vi.fn().mockResolvedValue([]),
    createDiscussion: vi.fn().mockResolvedValue({
      id: 'd1',
      project_id: 'p1',
      task_id: null,
      title: 'Discussion',
      version: 1,
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
      archived_at: null,
      archived: false,
    }),
    getDiscussion: vi.fn().mockResolvedValue({
      id: 'd1',
      project_id: 'p1',
      task_id: null,
      title: 'Discussion',
      version: 1,
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
      archived_at: null,
      archived: false,
    }),
    patchDiscussion: vi.fn().mockResolvedValue({
      id: 'd1',
      project_id: 'p1',
      task_id: null,
      title: 'Discussion',
      version: 2,
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
      archived_at: null,
      archived: true,
    }),
    listMessages: vi.fn().mockResolvedValue([]),
    createMessage: vi.fn().mockResolvedValue({
      id: 'm1',
      discussion_id: 'd1',
      number: 1,
      author_participant_id: testParticipant.id,
      body: 'hello',
      current_revision: 1,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    editMessage: vi.fn().mockResolvedValue({
      id: 'm1',
      discussion_id: 'd1',
      number: 1,
      author_participant_id: testParticipant.id,
      body: 'edited',
      current_revision: 2,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    listMessageRevisions: vi.fn().mockResolvedValue([]),
    listProposals: vi.fn().mockResolvedValue([]),
    createProposal: vi.fn().mockResolvedValue({
      id: 'pr1',
      discussion_id: 'd1',
      message_id: null,
      title: 'Proposal',
      body: 'Body',
      status: 'open',
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
      decided_at: null,
    }),
    decideProposal: vi.fn().mockResolvedValue({
      id: 'dec1',
      proposal_id: 'pr1',
      decision: 'accept',
      rationale: 'ok',
      decided_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    listDocuments: vi.fn().mockResolvedValue([]),
    uploadDocument: vi.fn().mockResolvedValue({
      document: makeDocument(),
      changed: true,
    }),
    importDocuments: vi.fn().mockResolvedValue({
      created: 0,
      updated: 0,
      unchanged: 0,
      documents: [],
    }),
    getDocument: vi.fn().mockResolvedValue(makeDocument()),
    listDocumentRevisions: vi.fn().mockResolvedValue([]),
    updateDocument: vi.fn().mockResolvedValue({
      document: makeDocument(),
      changed: false,
    }),
    approveDocument: vi.fn().mockResolvedValue({ document: makeDocument() }),
    archiveDocument: vi.fn().mockResolvedValue({ document: makeDocument() }),
    restoreDocumentRevision: vi.fn().mockResolvedValue({
      document: makeDocument(),
      revision: {
        id: 'dr1',
        document_id: 'doc1',
        revision_number: 1,
        sha256: 'a'.repeat(64),
        source: 'upload',
        created_by: testParticipant.id,
        created_at: '2026-01-01T00:00:00+00:00',
        content: '# Readme',
      },
    }),
    getDocumentRevision: vi.fn().mockResolvedValue({
      id: 'dr1',
      document_id: 'doc1',
      revision_number: 1,
      sha256: 'a'.repeat(64),
      source: 'upload',
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
      content: '# Readme',
    }),
    listDiscussionRuns: vi.fn().mockResolvedValue([]),
    getRun: vi.fn().mockResolvedValue({
      run: {
        id: 'cr1',
        colleague_id: 'col1',
        project_id: 'p1',
        discussion_id: 'd1',
        trigger_message_id: 'm1',
        response_message_id: 'm2',
        status: 'completed',
        error_code: null,
        steps: 1,
        created_at: '2026-01-01T00:00:00+00:00',
        updated_at: '2026-01-01T00:00:00+00:00',
      },
      manifest: null,
      tool_calls: [],
    }),
    listTaskProposals: vi.fn().mockResolvedValue([]),
    approveTaskProposal: vi.fn().mockResolvedValue({
      proposal: makeTaskProposal({ status: 'accepted' }),
      task: makeTask(),
    }),
    rejectTaskProposal: vi.fn().mockResolvedValue({
      proposal: makeTaskProposal({ status: 'rejected' }),
    }),
    listVotes: vi.fn().mockResolvedValue({ votes: [], total_weight: 0 }),
    castVote: vi.fn().mockResolvedValue({
      vote: {
        id: 'v1',
        task_id: 't1',
        participant_id: testParticipant.id,
        participant_handle: testParticipant.handle,
        weight: 1,
        created_at: '2026-01-01T00:00:00+00:00',
      },
      created: true,
    }),
    removeVote: vi.fn().mockResolvedValue(undefined),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    listProjectMembers: vi.fn().mockResolvedValue([]),
    addProjectMember: vi.fn().mockResolvedValue({
      participant_id: testParticipant.id,
      scope_kind: 'project',
      scope_id: 'p1',
      role: 'member',
      archived: false,
      created_at: '2026-01-01T00:00:00+00:00',
    }),
    removeProjectMember: vi.fn().mockResolvedValue(undefined),
    createInvitation: vi.fn().mockResolvedValue({
      id: 'inv1',
      token: 'token',
      email: 'new@example.test',
      project_id: 'p1',
      role: 'member',
      expires_at: '2026-01-08T00:00:00+00:00',
    }),
    acceptInvitation: vi.fn().mockResolvedValue({
      participant: testParticipant,
      csrf_token: 'csrf-test',
      role: 'member',
      deprecated: false,
    }),
    acceptInvitationTotp: vi.fn().mockResolvedValue({
      participant: testParticipant,
      csrf_token: 'csrf-test',
      role: 'member',
      deprecated: false,
    }),
    getStopState: vi.fn().mockResolvedValue({
      installation: { stopped: false, reason: null },
      projects: [],
      participants: [],
    }),
    stop: vi.fn().mockResolvedValue({
      installation: { stopped: true, reason: 'maintenance' },
      projects: [],
      participants: [],
    }),
    resume: vi.fn().mockResolvedValue({
      installation: { stopped: false, reason: null },
      projects: [],
      participants: [],
    }),
    listModelProviders: vi.fn().mockResolvedValue([]),
    createModelProvider: vi.fn().mockResolvedValue(makeProvider()),
    patchModelProvider: vi.fn().mockResolvedValue(makeProvider()),
    deleteModelProvider: vi.fn().mockResolvedValue(undefined),
    testModelProvider: vi.fn().mockResolvedValue({
      ok: true,
      method: 'models_list',
      latency_ms: 12,
      error_code: null,
      models_discovered: null,
      checked_at: '2026-01-01T00:00:00+00:00',
    }),
    testModelProviderDraft: vi.fn().mockResolvedValue({
      ok: true,
      method: 'models_list',
      latency_ms: 12,
      error_code: null,
      models_discovered: null,
      checked_at: '2026-01-01T00:00:00+00:00',
    }),
    refreshProviderModels: vi.fn().mockResolvedValue({
      ok: true,
      latency_ms: 10,
      error_code: null,
      models_discovered: 0,
      created: 0,
    }),
    listModelConfigs: vi.fn().mockResolvedValue([]),
    createModelConfig: vi.fn().mockResolvedValue(makeConfig()),
    patchModelConfig: vi.fn().mockResolvedValue(makeConfig()),
    deleteModelConfig: vi.fn().mockResolvedValue(undefined),
    checkModelConfig: vi.fn().mockResolvedValue({
      ok: true,
      model_id: 'qwen4-35b-a3b',
      provider_id: 'prov1',
      config_id: 'cfg1',
      checked_at: '2026-01-01T00:00:00+00:00',
      duration_ms: 42,
      error_code: null,
      error_detail: null,
    }),
    listJobs: vi.fn().mockResolvedValue([]),
    listColleagues: vi.fn().mockResolvedValue([]),
    listProjectColleagues: vi.fn().mockResolvedValue([]),
    getColleague: vi.fn().mockResolvedValue(makeColleague()),
    listColleagueRevisions: vi
      .fn()
      .mockResolvedValue([makeRevision()]),
    createColleague: vi.fn().mockResolvedValue(makeColleague()),
    updateColleague: vi.fn().mockResolvedValue(makeColleague()),
    getColleagueStats: vi.fn().mockResolvedValue({
      colleague_id: 'col1',
      kind: 'internal',
      assignments_total: null,
      submissions_total: null,
      reviews_total: null,
      model_runs_total: 0,
    }),
    addColleagueRevision: vi.fn().mockResolvedValue(makeRevision()),
    disableColleague: vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'disabled' })),
    enableColleague: vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'active' })),
    archiveColleague: vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'archived', archived: true })),
    restoreColleague: vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'active', archived: false })),
    checkColleagueHandle: vi.fn((handle: string) =>
      Promise.resolve({
        handle,
        available: true,
        reason_code: null,
        suggestion: null,
      }),
    ),
    repairColleagueParticipants: vi.fn().mockResolvedValue({
      linked: [],
      linked_count: 0,
      with_participant: 0,
    }),
    completeColleague: vi
      .fn()
      .mockResolvedValue({ run: makeRun(), content: 'hello!' }),
    listModelRuns: vi
      .fn()
      .mockResolvedValue({ runs: [], total: 0, limit: 20, offset: 0 }),
    getModelRun: vi.fn().mockResolvedValue(makeRun()),
    getInstallationBudget: vi.fn().mockResolvedValue(makeBudget()),
    putInstallationBudget: vi.fn().mockResolvedValue(makeBudget()),
    totpEnable: vi.fn().mockResolvedValue({
      secret: 'JBSWY3DPEHPK3PXP',
      provisioning_uri: 'otpauth://totp/AppTrek:owner?secret=JBSWY3DPEHPK3PXP',
      backup_codes: ['ABCD-1234', 'EFGH-5678'],
    }),
    totpVerify: vi.fn().mockResolvedValue({ totp_enabled: true }),
    totpDisable: vi.fn().mockResolvedValue({ totp_enabled: false }),
    getRepository: vi.fn().mockResolvedValue(null),
    putRepository: vi.fn().mockResolvedValue(makeRepository()),
    testRepository: vi.fn().mockResolvedValue({
      ok: true,
      error_code: null,
      branch: 'main',
      sha: 'a'.repeat(40),
    }),
    tokenOptions: vi.fn().mockResolvedValue({ assignments: [], documents: [] }),
    listProjectTokens: vi.fn().mockResolvedValue([]),
    createProjectToken: vi.fn().mockResolvedValue({
      token: makeToken(),
      raw_token: 'ap_TESTTOKENmock',
    }),
    revokeProjectToken: vi
      .fn()
      .mockResolvedValue(makeToken({ revoked_at: '2026-01-02T00:00:00+00:00' })),
    compareSubmission: vi.fn(),
    verifyGit: vi.fn().mockResolvedValue({
      ok: true,
      error_code: null,
      verify: {
        ok: true,
        error_code: null,
        contained_in_base: true,
        rebase_required: false,
        base_drift: false,
      },
      commit: {
        ok: true,
        error_code: null,
        exists: true,
        sha: 'a'.repeat(40),
        parents: [],
        message_subject: 'commit',
        author_date: null,
      },
      compare: {
        ok: true,
        error_code: null,
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        files_changed: 1,
        additions: 1,
        deletions: 0,
        truncated: false,
        files: ['app.py'],
      },
      checks: {
        ok: true,
        error_code: null,
        state: 'success',
        source: 'checks',
        total: 1,
        failed_names: [],
      },
      protection: {
        ok: true,
        error_code: null,
        protected: true,
        required_checks: ['unit'],
        required_reviews: 1,
        weak_protection: false,
      },
      sha: 'a'.repeat(40),
      base_branch: 'main',
      manual_merge_required: false,
    }),
    getPublication: vi.fn().mockResolvedValue(null),
    confirmPublication: vi.fn().mockResolvedValue({
      publication: makePublication(),
      created: true,
      warning: null,
      reason_code: null,
    }),
    recheckPublication: vi.fn().mockResolvedValue({
      publication: makePublication(),
    }),
    ...overrides,
  };
}

export function makeDocument(
  overrides: Partial<ProjectDocument> = {},
): ProjectDocument {
  return {
    id: 'doc1',
    project_id: 'p1',
    key: 'docs/readme.md',
    title: 'Readme',
    source_kind: 'upload',
    path: null,
    // KNOW-01 catalog fields and the optimistic-concurrency state version.
    category: 'main',
    status: 'draft',
    summary: null,
    tags: [],
    row_version: 1,
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    latest: {
      id: 'dr1',
      document_id: 'doc1',
      revision_number: 1,
      sha256: 'a'.repeat(64),
      source: 'upload',
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    },
    content: '# Readme',
    ...overrides,
  };
}

export function makeTaskProposal(
  overrides: Partial<TaskProposal> = {},
): TaskProposal {
  return {
    id: 'tp1',
    project_id: 'p1',
    colleague_id: 'col1',
    run_id: 'cr1',
    discussion_id: 'd1',
    title: 'Proposed task',
    description: 'Do the thing',
    risk: 'low',
    autonomy: 'a1',
    formality: 'l1',
    source_refs: [],
    status: 'open',
    created_task_id: null,
    decided_by: null,
    decided_at: null,
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeProvider(
  overrides: Partial<ModelProvider> = {},
): ModelProvider {
  return {
    id: 'prov1',
    name: 'Local',
    kind: 'openai_compatible',
    auth_methods: ['none', 'api_key'],
    models_total: 0,
    models_enabled: 0,
    base_url: 'http://127.0.0.1:9999/v1',
    has_api_key: false,
    masked_api_key: null,
    timeout_seconds: 30,
    max_output_tokens: 1024,
    is_enabled: true,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: 'cfg1',
    provider_id: 'prov1',
    model_id: 'qwen4-35b-a3b',
    display_name: 'Qwen',
    capabilities: {},
    context_window: 8192,
    context_window_declared: null,
    max_output_tokens: null,
    limits: {
      declared: null,
      chosen: 8192,
      system_limit: 24000,
      reserve: 512,
      effective_context: 8192,
      effective_prompt: 7680,
      limited_by: 'model' as const,
      max_output: { model: null, provider: 1024, colleague: 64, effective: 64 },
    },
    is_default: false,
    is_enabled: true,
    cost_input_per_1k: '0.000000',
    cost_output_per_1k: '0.000000',
    currency: 'USD',
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeRevision(
  overrides: Partial<ColleagueRevision> = {},
): ColleagueRevision {
  return {
    id: 'rev1',
    colleague_id: 'col1',
    revision_number: 1,
    persona_text: 'You are Alice.',
    model_config_id: 'cfg1',
    temperature: '0.700',
    max_tokens: 64,
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeColleague(overrides: Partial<Colleague> = {}): Colleague {
  return {
    id: 'col1',
    name: 'Alice',
    handle: 'alice',
    portrait_path: null,
    is_system_secretary: false,
    status: 'active',
    archived: false,
    kind: 'internal',
    participant_id: null,
    external_model: null,
    external_harness: null,
    created_at: '2026-01-01T00:00:00+00:00',
    revision: makeRevision(),
    ...overrides,
  };
}

export function makeRun(overrides: Partial<ModelRun> = {}): ModelRun {
  return {
    id: 'run1',
    colleague_id: 'col1',
    project_id: null,
    purpose: 'chat',
    provider_id: 'prov1',
    requested_model_id: 'qwen4-35b-a3b',
    actual_model_id: 'qwen4-35b-a3b',
    config_revision_id: 'rev1',
    prompt_tokens: 11,
    completion_tokens: 5,
    cost_amount: '0.000000',
    currency: 'USD',
    latency_ms: 42,
    status: 'ok',
    error_code: null,
    request_fingerprint: 'f'.repeat(64),
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job1',
    kind: 'model_run',
    payload: {},
    status: 'pending',
    run_at: '2026-01-01T00:00:00+00:00',
    attempts: 0,
    max_attempts: 5,
    lease_owner: null,
    lease_expires_at: null,
    lease_epoch: null,
    last_error: null,
    created_at: '2026-01-01T00:00:00+00:00',
    updated_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeBudget(overrides: Partial<ModelBudget> = {}): ModelBudget {
  return {
    id: 'budget1',
    scope: 'installation',
    scope_id: null,
    period: 'monthly',
    limit_amount: '0.000000',
    spent_amount: '0.000000',
    currency: 'USD',
    updated_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function makeProjectBudget(
  overrides: Partial<ModelBudget> = {},
): ModelBudget {
  return makeBudget({
    id: 'pbudget1',
    scope: 'project',
    scope_id: 'p1',
    limit_amount: '100.000000',
    spent_amount: '42.500000',
    ...overrides,
  });
}
