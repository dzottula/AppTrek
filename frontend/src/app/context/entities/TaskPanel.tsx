import { TaskStaffing } from '../../../components/Staffing';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useBeforeUnload, useSearchParams } from 'react-router-dom';
import { TaskRelations } from '../../../components/TaskRelations';
import { TaskSpecification } from '../../../components/TaskSpecification';
import { StrategyChat } from '../../../components/StrategyChat';
import { describeApiError } from '../../../api/errors';
import {
  type ApprovalDecision,
  type PolicyDecision,
  type ProjectMember,
  type ReviewVerdict,
  type SpecCriterion,
  type SpecRevision,
  type Submission,
  type Task,
  type TaskCommand,
  type TaskEvent,
  type TaskExecution,
} from '../../../api/types';
import { useApiClient, useAuth } from '../../../auth/AuthProvider';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { CriteriaEditor } from '../../../components/CriteriaEditor';
import { SubmissionFacts } from '../../../components/SubmissionFacts';
import { TaskResultDecision } from '../../../components/TaskResultDecision';
import { TaskAssignmentPackage } from '../../../components/TaskAssignmentPackage';
import { MarkdownView } from '../../../components/MarkdownView';
import { GitPanel } from '../../../components/GitPanel';
import { useI18n } from '../../../i18n';
import type { TranslationKey } from '../../../i18n/ru';
import { useEventReload } from '../../../app/useEventReload';
import { useScopeGuard } from '../../../app/useScopeGuard';
import {
  Dialog,
  EmptyState,
  FormField,
  HelpHint,
  LoadingState,
  Tabs,
} from '../../../shared/ui';

// Контекстная основная команда состояния (CR-11): одна понятная команда,
// остальные операции состояния — в «Ещё действия».
const PRIMARY_COMMAND: Record<Task['state'], TaskCommand> = {
  idea: 'plan',
  planned: 'start',
  in_progress: 'submit_review',
  in_review: 'approve',
  done: 'reopen',
};

const COMMANDS_BY_STATE: Record<Task['state'], TaskCommand[]> = {
  idea: ['plan', 'archive'],
  planned: ['start', 'archive'],
  in_progress: ['submit_review', 'archive'],
  in_review: ['approve', 'request_changes', 'archive'],
  done: ['reopen', 'archive'],
};

// Контекстные операции рабочего процесса, видимые только по состоянию
// и решению Policy Engine; их решения проверяются тем же способом,
// что и жизненный цикл (без локальных эвристик).
const WORKFLOW_ACTIONS = [
  'create_submission',
  'create_review',
  'create_approval',
  'spec_revision',
  'create_evidence',
] as const;

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

const TABS: Array<{ id: string; labelKey: TranslationKey }> = [
  { id: 'overview', labelKey: 'task.tabOverview' },
  { id: 'spec', labelKey: 'task.tabSpec' },
  { id: 'management', labelKey: 'task.tabManagement' },
  { id: 'activity', labelKey: 'task.tabHistory' },
  { id: 'results', labelKey: 'task.tabResults' },
  { id: 'runs', labelKey: 'task.tabRuns' },
  { id: 'links', labelKey: 'task.tabLinks' },
];

// Осмысленные типы ручного доказательства — значения из допустимого
// набора контракта (альтернативные доказательства публикации),
// а не произвольная строка.
const EVIDENCE_KINDS: Array<{
  value: string;
  labelKey: TranslationKey;
}> = [
  { value: 'url', labelKey: 'task.evidenceKindUrl' },
  { value: 'document', labelKey: 'task.evidenceKindDocument' },
  { value: 'manual_check', labelKey: 'task.evidenceKindManualCheck' },
];

type PolicyEntry =
  | { status: 'checking' }
  | { status: 'loaded'; decision: PolicyDecision }
  | { status: 'error' };

function StateBadge({ state }: { state: Task['state'] }) {
  const { t } = useI18n();
  return (
    <span className={`state-badge state-${state}`}>{t(STATE_LABEL[state])}</span>
  );
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function CriteriaList({ criteria }: { criteria: SpecCriterion[] }) {
  const { t } = useI18n();
  return (
    <ul className="spec-list">
      {criteria.map((criterion) => (
        <li key={criterion.key} className="spec-item">
          <strong>{criterion.title}</strong>
          {criterion.required ? null : (
            <span className="muted"> · {t('task.criterionOptional')}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function TaskPanel({ taskId }: { taskId: string }) {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();

  const [task, setTask] = useState<Task | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [execution, setExecution] = useState<TaskExecution>();
  const [executionError, setExecutionError] = useState(false);
  const [resolveBlocker, setResolveBlocker] = useState<string>();
  const [blockerComment, setBlockerComment] = useState('');
  const [blockerError, setBlockerError] = useState('');
  const [closingBlocker, setClosingBlocker] = useState(false);
  const [revisions, setRevisions] = useState<SpecRevision[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [policy, setPolicy] = useState<Record<string, PolicyEntry>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [participants, setParticipants] = useState<Map<string, string> | null>(
    null,
  );
  const [projectRole, setProjectRole] = useState('');
  const [projectName, setProjectName] = useState<string | null>(null);
  const [projectLeadId, setProjectLeadId] = useState<string | null>(null);

  const [params] = useSearchParams();
  const selectedTab = params.get('tab');
  const initialTab = TABS.find((item) => item.id === selectedTab)?.id ?? 'overview';
  const [tab, setTab] = useState(initialTab);

  // Диалоги — единственное место форм (CR-11): постоянных административных
  // форм на карточке нет, операции открываются явным действием.
  const [specDialogOpen, setSpecDialogOpen] = useState(false);
  const [specBody, setSpecBody] = useState('');
  const [specVersion, setSpecVersion] = useState(0);
  const [specBaseline, setSpecBaseline] = useState('');
  const [useSpecWorkflow, setUseSpecWorkflow] = useState(false);
  const [draftCriteria, setDraftCriteria] = useState<SpecCriterion[]>([]);
  const dirtySpec = specDialogOpen && specBaseline !== JSON.stringify([specBody, draftCriteria]);
  const [submissionSpec, setSubmissionSpec] = useState<SpecRevision | null>(null);
  const [evidenceSubmission, setEvidenceSubmission] = useState('');
  const [criterion, setCriterion] = useState('');
  const [outcome, setOutcome] = useState<'not_run' | 'passed' | 'failed'>('not_run');
  const [addingSpec, setAddingSpec] = useState(false);
  const [specError, setSpecError] = useState<string | null>(null);

  useBeforeUnload(useCallback((event) => {
    if (dirtySpec) event.preventDefault();
  }, [dirtySpec]));

  useEffect(() => {
    if (!dirtySpec) return;
    const guard = (event: Event) => {
      if (!window.confirm(t('mgt02.unsavedSpec'))) event.preventDefault();
      else setSpecDialogOpen(false);
    };
    const followLink = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a[href]');
      if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || link.getAttribute('target')) return;
      guard(event);
      if (event.defaultPrevented) event.stopPropagation();
    };
    window.addEventListener('apptrek:before-navigate', guard);
    document.addEventListener('click', followLink, true);
    return () => {
      window.removeEventListener('apptrek:before-navigate', guard);
      document.removeEventListener('click', followLink, true);
    };
  }, [dirtySpec, t]);

  useEffect(() => {
    if (!dirtySpec) return;
    const sentinel = { ...window.history.state, apptrekSpecEditor: taskId };
    if (window.history.state?.apptrekSpecEditor !== taskId) window.history.pushState(sentinel, '');
    function handleBack() {
      if (window.history.state?.apptrekSpecEditor === taskId) return;
      if (window.confirm(t('mgt02.unsavedSpec'))) {
        window.removeEventListener('popstate', handleBack);
        setSpecDialogOpen(false);
        window.history.back();
      } else {
        window.history.pushState(sentinel, '');
      }
    }
    window.addEventListener('popstate', handleBack);
    return () => window.removeEventListener('popstate', handleBack);
  }, [dirtySpec, taskId, t]);

  const [submitDialogOpen, setSubmitDialogOpen] = useState(false);
  const [submissionSummary, setSubmissionSummary] = useState('');
  const [submissionReport, setSubmissionReport] = useState('');
  const [submissionLinks, setSubmissionLinks] = useState('');
  const [submissionAdvanced, setSubmissionAdvanced] = useState(false);
  const [submissionPayload, setSubmissionPayload] = useState('');
  const [savingSubmission, setSavingSubmission] = useState(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submissionDone, setSubmissionDone] = useState(false);

  const [reviewTarget, setReviewTarget] = useState<Submission | null>(null);
  const [reviewVerdict, setReviewVerdict] = useState<ReviewVerdict>('approve');
  const [reviewComment, setReviewComment] = useState('');
  const [savingReview, setSavingReview] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewDoneFor, setReviewDoneFor] = useState<string | null>(null);

  const [approvalCommand, setApprovalCommand] = useState<TaskCommand | null>(
    null,
  );
  const [approvalDecision, setApprovalDecision] =
    useState<ApprovalDecision>('approve');
  const [approvalComment, setApprovalComment] = useState('');
  const [savingApproval, setSavingApproval] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalDone, setApprovalDone] = useState(false);

  const [evidenceDialogOpen, setEvidenceDialogOpen] = useState(false);
  const [evidenceKind, setEvidenceKind] = useState('url');
  const [evidenceText, setEvidenceText] = useState('');
  const [savingEvidence, setSavingEvidence] = useState(false);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [evidenceDone, setEvidenceDone] = useState(false);

  // Явный выбор исполнителя для start (CR-11/CR-13): команда не подставляет
  // текущего участника молча.
  const [assigneePickOpen, setAssigneePickOpen] = useState(false);
  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [pickedAssignee, setPickedAssignee] = useState('');

  const [pendingCommand, setPendingCommand] = useState<TaskCommand | null>(
    null,
  );
  const [commandError, setCommandError] = useState<string | null>(null);
  const [moreReason, setMoreReason] = useState('');

  // Защита от гонок при смене задачи (CR-03): поздний ответ по старой задаче
  // не подменяет данные актуальной, мутации выполняются только в своём scope.
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `task:${taskId}`;

  const availableCommands: TaskCommand[] = task
    ? task.archived
      ? []
      : COMMANDS_BY_STATE[task.state]
    : [];
  const primaryCommand: TaskCommand | null =
    task && !task.archived ? PRIMARY_COMMAND[task.state] : null;
  const secondaryCommands = availableCommands.filter(
    (command) => command !== primaryCommand,
  );

  // Смена scope сбрасывает ID-зависимые данные, ошибки, формы и вкладку.
  useEffect(() => {
    setTask(null);
    setEvents([]);
    setExecution(undefined);
    setExecutionError(false);
    setResolveBlocker(undefined);
    setBlockerComment('');
    setBlockerError('');
    setClosingBlocker(false);
    setRevisions([]);
    setSubmissions([]);
    setPolicy({});
    setLoadError(null);
    setProjectName(null);
    setTab(initialTab);
    setSpecDialogOpen(false);
    setSpecBody('');
    setSpecError(null);
    setSubmitDialogOpen(false);
    setSubmissionSummary('');
    setSubmissionLinks('');
    setSubmissionAdvanced(false);
    setSubmissionPayload('');
    setSubmissionError(null);
    setSubmissionDone(false);
    setReviewTarget(null);
    setReviewComment('');
    setReviewError(null);
    setReviewDoneFor(null);
    setApprovalCommand(null);
    setApprovalError(null);
    setApprovalDone(false);
    setEvidenceDialogOpen(false);
    setEvidenceError(null);
    setEvidenceDone(false);
    setAssigneePickOpen(false);
    setMembers(null);
    setMembersError(null);
    setPickedAssignee('');
    setPendingCommand(null);
    setCommandError(null);
    setMoreReason('');
  }, [taskId]);

  useEffect(() => setTab(initialTab), [initialTab]);

  const loadPolicy = useCallback(
    async (currentTask: Task, attempt: number, actions: string[]) => {
      if (actions.length === 0) {
        return;
      }
      setPolicy((current) => {
        const next = { ...current };
        actions.forEach((action) => {
          next[action] = { status: 'checking' };
        });
        return next;
      });
      const entries = await Promise.all(
        actions.map(async (action) => {
          try {
            const decision = await client.getPolicyDecision(
              currentTask.id,
              action,
            );
            return [action, { status: 'loaded', decision }] as const;
          } catch {
            // Ошибка проверки — не запрет и не разрешение (CR-11): она
            // честно помечается и не подменяет решение Policy Engine.
            return [action, { status: 'error' }] as const;
          }
        }),
      );
      if (!isLive(scope, attempt)) {
        return;
      }
      setPolicy((current) => {
        const next = { ...current };
        entries.forEach(([action, entry]) => {
          next[action] = entry;
        });
        return next;
      });
    },
    [client, isLive, scope],
  );

  const loadNames = useCallback(async () => {
    try {
      const list = await client.listParticipants();
      setParticipants(new Map(list.map((p) => [p.id, p.display_name])));
    } catch {
      setParticipants(null);
    }
  }, [client]);

  // Флаги успеха выставляются после reload(); здесь они не сбрасываются,
  // чтобы перезагрузка по SSE не прятала подтверждение.
  const reload = useCallback(async () => {
    const attempt = enter(scope);
    void client.getTaskExecution(taskId).then(result => {
      if (isLive(scope, attempt)) { setExecution(result); setExecutionError(false); }
    }).catch(() => {
      if (isLive(scope, attempt)) setExecutionError(true);
    });
    const [loadedTask, loadedEvents, loadedRevisions, loadedSubmissions] =
      await Promise.all([
        client.getTask(taskId),
        client.listTaskEvents(taskId),
        client.listSpecRevisions(taskId),
        client.listTaskSubmissions(taskId),
      ]);
    if (!isLive(scope, attempt)) {
      return;
    }
    setTask(loadedTask);
    setEvents(loadedEvents);
    setRevisions([...loadedRevisions].sort((a, b) => b.number - a.number));
    setSubmissions(loadedSubmissions);
    void loadPolicy(
      loadedTask,
      attempt,
      Array.from(
        new Set<string>([
          ...(loadedTask.archived ? [] : COMMANDS_BY_STATE[loadedTask.state]),
          ...WORKFLOW_ACTIONS,
        ]),
      ),
    );
  }, [client, taskId, loadPolicy, enter, isLive, scope]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await reload();
    } catch (err) {
      // Ошибка устаревшей задачи не показывается в новой (CR-03).
      if (scopeMatches(scope)) {
        setLoadError(describeApiError(err, t).message);
      }
    } finally {
      setLoading(false);
    }
  }, [reload, t, scopeMatches, scope]);

  useEffect(() => {
    void load();
    void loadNames();
  }, [load, loadNames]);

  // Имя проекта нужно только для ссылки; отказ честно оставляет ID.
  const projectId = task?.project_id ?? null;
  useEffect(() => {
    setProjectRole('');
    setProjectLeadId(null);
    if (!projectId) {
      setProjectName(null);
      return;
    }
    let active = true;
    client
      .getProject(projectId)
      .then((project) => {
        if (active) {
          setProjectName(project.name);
          setProjectRole(project.role ?? '');
          setProjectLeadId(project.lead_id ?? null);
        }
      })
      .catch(() => {
        if (active) {
          setProjectName(null);
        }
      });
    return () => {
      active = false;
    };
  }, [client, projectId]);

  useEventReload(
    () => {
      void reload().catch((err: unknown) => {
        if (scopeMatches(scope)) {
          setLoadError(describeApiError(err, t).message);
        }
      });
    },
    (event) =>
      /^(task|assignment)\./.test(event.type) &&
      (event.aggregate_id === taskId ||
        event.payload?.task_id === taskId ||
        event.aggregate_id === task?.project_id),
  );

  const nameFor = (participantId: string | null) => {
    if (!participantId) {
      return '—';
    }
    return participants?.get(participantId) ?? shortId(participantId);
  };

  function policyEntryFor(action: string): PolicyEntry {
    return policy[action] ?? { status: 'checking' };
  }

  /** Загруженное решение или null (проверка/ошибка) — без подмены. */
  function decisionFor(action: string): PolicyDecision | null {
    const entry = policyEntryFor(action);
    return entry.status === 'loaded' ? entry.decision : null;
  }

  /** Решение не подменяется: кнопка активна только при явном allow. */
  function policyAllows(action: string): boolean {
    return decisionFor(action)?.decision === 'allow';
  }

  function PolicyStatus({ action }: { action: string }) {
    const entry = policyEntryFor(action);
    if (entry.status === 'checking') {
      return <span className="muted policy-reason">{t('task.policyChecking')}</span>;
    }
    if (entry.status === 'error') {
      return (
        <span className="muted policy-reason" role="alert">
          {t('task.policyError')}
        </span>
      );
    }
    const { decision, reason_code: reasonCode } = entry.decision;
    if (decision === 'allow') {
      return null;
    }
    const label =
      decision === 'ask' ? t('task.policyAsk') : t('task.policyDeny');
    return (
      <span className="muted policy-reason">
        {label}
        {reasonCode ? `: ${reasonCode}` : ''}
      </span>
    );
  }

  async function executeCommand(
    command: TaskCommand,
    options: { assignee?: string; reason?: string } = {},
  ) {
    if (!task || task.id !== taskId || !scopeMatches(scope)) {
      return;
    }
    const reason = options.reason?.trim();
    setPendingCommand(command);
    setCommandError(null);
    try {
      await client.runTaskCommand(task.id, {
        command,
        expected_version: task.version,
        ...(command === 'start'
          ? {
              // Назначение всегда явное: сохраняем текущего исполнителя
              // или передаём выбранного в диалоге (CR-13).
              assignee_participant_id:
                options.assignee ?? task.team?.coder ?? task.assignee_participant_id ?? null,
            }
          : {}),
        ...(reason ? { reason } : {}),
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setMoreReason('');
      await reload();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setCommandError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setPendingCommand(null);
      }
    }
  }

  /** Основная команда: start без исполнителя сначала спрашивает, кто берёт. */
  async function runPrimary() {
    if (!task || !primaryCommand) {
      return;
    }
    if (primaryCommand === 'start' && !task.team && !task.assignee_participant_id) {
      setPickedAssignee('');
      setMembers(null);
      setMembersError(null);
      setAssigneePickOpen(true);
      try {
        const list = await client.listProjectMembers(task.project_id);
        if (scopeMatches(scope)) {
          setMembers(list);
        }
      } catch (err) {
        if (scopeMatches(scope)) {
          setMembersError(describeApiError(err, t).message);
        }
      }
      return;
    }
    await executeCommand(primaryCommand);
  }

  function openSpecDialog(revision = revisions[0], managed = false) {
    const body = revision?.body ?? '';
    const criteria = revision?.criteria ?? [];
    setSpecBody(body);
    setSpecVersion(task?.version ?? 0);
    setDraftCriteria(criteria);
    setSpecBaseline(JSON.stringify([body, criteria]));
    setUseSpecWorkflow(managed && task?.spec_state == null && projectRole === 'owner'
      && (task?.state === 'idea' || task?.state === 'planned'));
    setSpecError(null);
    setSpecDialogOpen(true);
  }

  function closeSpecDialog() {
    if (!dirtySpec || window.confirm(t('mgt02.unsavedSpec'))) setSpecDialogOpen(false);
  }

  async function onAddSpec(event: FormEvent) {
    event.preventDefault();
    if (!task || task.id !== taskId || !scopeMatches(scope)) {
      return;
    }
    if (!specBody.trim()) {
      return;
    }
    setAddingSpec(true);
    setSpecError(null);
    try {
      await client.createSpecRevision(task.id, {
        body: specBody.trim(),
        expected_version: specVersion,
        ...(useSpecWorkflow ? { use_spec_workflow: true } : {}),
        ...(draftCriteria.length ? { criteria: draftCriteria } : {}),
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setSpecBody('');
      await reload();
      setSpecDialogOpen(false);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setSpecError(describeApiError(err, t).message);
      await reload().catch(() => undefined);
    } finally {
      if (scopeMatches(scope)) {
        setAddingSpec(false);
      }
    }
  }

  function openSubmitDialog() {
    setSubmissionSpec(task?.spec_state == null ? revisions[0] ?? null
      : revisions.find((item) => item.id === task.approved_spec_revision_id) ?? null);
    setSubmissionSummary('');
    setSubmissionLinks('');
    setSubmissionAdvanced(false);
    setSubmissionPayload('');
    setSubmissionError(null);
    setSubmitDialogOpen(true);
  }

  async function onCreateSubmission(event: FormEvent) {
    event.preventDefault();
    if (!task || task.id !== taskId || !scopeMatches(scope)) {
      return;
    }
    if (!submissionSummary.trim()) {
      return;
    }
    // Структурированный payload клиент собирает из полей формы; raw JSON —
    // необязательный расширенный режим совместимости (CR-11).
    const links = submissionLinks
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    let payload: Record<string, unknown> = {};
    if (links.length > 0) {
      payload = { links };
    }
    if (submissionAdvanced && submissionPayload.trim()) {
      try {
        const parsed = JSON.parse(submissionPayload);
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          throw new Error('invalid');
        }
        payload = { ...parsed, ...payload };
      } catch {
        setSubmissionError(t('task.jsonInvalid'));
        return;
      }
    }
    const executionSpec = task.spec_state == null ? revisions[0]?.id : task.approved_spec_revision_id;
    if (submissionSpec?.id !== executionSpec) {
      setSubmissionError(t('facts.older'));
      return;
    }
    setSavingSubmission(true);
    setSubmissionError(null);
    try {
      await client.createSubmission(task.id, {
        summary: submissionSummary.trim(),
        ...(submissionSpec && (task.spec_state != null || submissionSpec.criteria?.length)
          ? { spec_revision_id: submissionSpec.id } : {}),
        ...(submitForExecutor && task.assignee_participant_id ? { on_behalf_of: task.assignee_participant_id } : {}),
        ...(submissionReport.trim() ? { payload: { ...payload, report_markdown: submissionReport.trim() } } :
          Object.keys(payload).length > 0 ? { payload } : {}),
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setSubmissionSummary('');
      setSubmissionReport('');
      setSubmissionLinks('');
      setSubmissionPayload('');
      await reload();
      setSubmissionDone(true);
      setSubmitDialogOpen(false);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setSubmissionError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setSavingSubmission(false);
      }
    }
  }

  function openReviewDialog(submission: Submission) {
    setReviewTarget(submission);
    setReviewVerdict('approve');
    setReviewComment('');
    setReviewError(null);
  }

  async function onCreateReview(event: FormEvent) {
    event.preventDefault();
    const target = reviewTarget;
    if (!task || task.id !== taskId || !target || !scopeMatches(scope)) {
      return;
    }
    setSavingReview(true);
    setReviewError(null);
    try {
      await client.createReview(task.id, {
        submission_id: target.id,
        verdict: reviewVerdict,
        comment: reviewComment.trim() || null,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setReviewComment('');
      await reload();
      setReviewDoneFor(target.id);
      setReviewTarget(null);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setReviewError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setSavingReview(false);
      }
    }
  }

  function openApprovalDialog(command: TaskCommand) {
    setApprovalCommand(command);
    setApprovalDecision('approve');
    setApprovalComment('');
    setApprovalError(null);
  }

  async function onCreateApproval(event: FormEvent) {
    event.preventDefault();
    if (!task || task.id !== taskId || !approvalCommand || !scopeMatches(scope)) {
      return;
    }
    setSavingApproval(true);
    setApprovalError(null);
    try {
      // kind фиксирует политика: именно решение человека вида «риск»
      // снимает требование согласования (policy engine), выбор вида
      // пользователю не предлагается (CR-11).
      await client.createApproval(task.id, {
        kind: 'risk',
        decision: approvalDecision,
        comment: approvalComment.trim() || null,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setApprovalComment('');
      await reload();
      setApprovalDone(true);
      setApprovalCommand(null);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setApprovalError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setSavingApproval(false);
      }
    }
  }

  function openEvidenceDialog() {
    setEvidenceSubmission('');
    setCriterion('');
    setOutcome('not_run');
    setEvidenceKind('url');
    setEvidenceText('');
    setEvidenceError(null);
    setEvidenceDialogOpen(true);
  }

  async function onCreateEvidence(event: FormEvent) {
    event.preventDefault();
    if (!task || task.id !== taskId || !scopeMatches(scope)) {
      return;
    }
    if (!evidenceText.trim()) {
      return;
    }
    setSavingEvidence(true);
    setEvidenceError(null);
    try {
      await client.createEvidence(task.id, {
        kind: evidenceKind,
        uri_or_text: evidenceText.trim(),
        ...(evidenceSubmission ? { submission_id: evidenceSubmission, status: outcome } : {}),
        ...(criterion ? { criterion } : {}),
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setEvidenceText('');
      await reload();
      setEvidenceDone(true);
      setEvidenceDialogOpen(false);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setEvidenceError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setSavingEvidence(false);
      }
    }
  }

  async function confirmStart() {
    const assignee = pickedAssignee;
    setAssigneePickOpen(false);
    await executeCommand('start', { assignee });
  }

  if (loading && !task) {
    return <LoadingState label={t('task.loading')} />;
  }

  if (!task) {
    return (
      <div className="stack">
        {execution && !executionError && (execution.blocked_by.length > 0 || execution.blockers.length > 0) &&
          <div className="notice" role="status">
            {execution.blocked_by.length > 0 && <p>{t('mgbatch.blockedBy')} {execution.blocked_by.map(id =>
              <Link className="link" key={id} to={`/tasks/${id}`}>{id.slice(0, 8)} </Link>)}</p>}
            {execution.blockers.map(blocker => <div key={blocker.id} className="row wrap">
              <p>{blocker.reason}</p>
              {execution.assignment_id && ['owner', 'admin'].includes(projectRole) && <button className="button"
                type="button" onClick={() => {
                  setResolveBlocker(blocker.id); setBlockerError(''); setBlockerComment('');
                }}>{t('structure.resolveBlocker')}</button>}
            </div>)}
          </div>}
        <ErrorBanner message={loadError} />
      </div>
    );
  }

  const latestRevision = revisions.length > 0 ? revisions[0] : null;
  const latestCriteria =
    latestRevision?.criteria && Array.isArray(latestRevision.criteria)
      ? latestRevision.criteria
      : [];
  const olderRevisions = revisions.slice(1);
  const evidenceSpec = revisions.find((rev) =>
    rev.id === submissions.find((item) => item.id === evidenceSubmission)?.spec_revision_id
  );
  const stopped = availableCommands.some((command) => {
    const decision = decisionFor(command);
    return (
      decision !== null &&
      decision.decision === 'deny' &&
      (decision.reason_code ?? '').startsWith('stopped')
    );
  });
  const askCommand =
    availableCommands.find(
      (command) => decisionFor(command)?.decision === 'ask',
    ) ?? null;
  const canOpenSubmit =
    !task.archived && task.state === 'in_progress';
  const submitDecision = decisionFor('create_submission');
  const submitBlockedByPolicy =
    policyEntryFor('create_submission').status === 'error' ||
    (submitDecision !== null && submitDecision.decision !== 'allow');
  const submitForExecutor = task.spec_state != null && projectRole === 'owner' &&
    !!task.assignee_participant_id && task.assignee_participant_id !== session?.participant.id;
  const submitAssignedElsewhere =
    canOpenSubmit &&
    !submitForExecutor &&
    task.assignee_participant_id !== null &&
    task.assignee_participant_id !== session?.participant.id;
  const submissionAuthorLabel = (item: Submission) =>
    item.created_by === session?.participant.id
      ? t('task.submissionAuthorYou')
      : nameFor(item.created_by);

  const overviewTab = (
    <>
      <section className="card">
        <h3>{t('task.tabOverview')}</h3>
        <p className={task.description ? 'task-description' : 'muted'}>
          {task.description ?? t('task.descriptionEmpty')}
        </p>

        {task.spec_state ? <div className="row wrap">
          <button type="button" className="button" onClick={() => setTab('spec')}>{t('task.tabSpec')}</button>
          <span className="muted">{t(`mgt02.spec.${task.spec_state}`)}</span>
        </div> : <>
        <h4>
          {t('task.specLatest')}
          {latestRevision ? ` · ${t('task.specRevisionN')} #${latestRevision.number}` : ''}
        </h4>
        {latestRevision ? (
          <>
            <pre className="spec-body">{latestRevision.body}</pre>
            <h4>{t('task.criteria')}</h4>
            {latestCriteria.length > 0 ? (
              <CriteriaList criteria={latestCriteria} />
            ) : (
              <p className="muted">{t('task.criteriaEmpty')}</p>
            )}
          </>
        ) : (
          <p className="muted">
            {t('task.specLatestEmpty')} {t('task.specLatestMissingHint')}
          </p>
        )}
        {olderRevisions.length > 0 ? (
          <details className="integration-details">
            <summary>{t('task.specHistory')}</summary>
            <ul className="spec-list">
              {olderRevisions.map((revision) => (
                <li key={revision.id} className="spec-item">
                  <div className="spec-head">
                    <strong>
                      {t('task.specRevisionN')} #{revision.number}
                    </strong>
                    <span className="muted">
                      {revision.created_at
                        ? new Date(revision.created_at).toLocaleString()
                        : '—'}
                    </span>
                  </div>
                  <pre className="spec-body">{revision.body}</pre>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {!task.archived ? (
          <div className="form-actions">
            <button
              type="button"
              className="button"
              onClick={() => openSpecDialog()}
              disabled={!policyAllows('spec_revision')}
              title={
                policyEntryFor('spec_revision').status === 'error'
                  ? t('task.policyErrorHint')
                  : undefined
              }
            >
              {t('task.newRevision')}
            </button>
            <PolicyStatus action="spec_revision" />
          </div>
        ) : null}
        </>}
      </section>

      <section className="card">
        <h3>{t('task.manage')}</h3>
        <ErrorBanner message={commandError} />
        {task.archived ? <div className="notice">{t('task.archived')}</div> : null}
        {stopped ? <div className="notice">{t('task.stoppedNote')}</div> : null}

        {primaryCommand ? (
          <>
            <div className="policy-action">
              <button
                type="button"
                className="button primary"
                onClick={() => void runPrimary()}
                disabled={!policyAllows(primaryCommand) || pendingCommand !== null}
              >
                {t(primaryCommand === 'approve' && task.spec_state != null
                  ? 'mgt03.closeTask' : `command.${primaryCommand}` as TranslationKey)}
              </button>
              <PolicyStatus action={primaryCommand} />
            </div>

            {askCommand ? (
              <div className="notice">
                <strong>{t('task.approvalRequired')}</strong>
                <div className="muted">
                  {t('task.approvalForAction')}:{' '}
                  {t(`command.${askCommand}` as TranslationKey)}
                </div>
                <div className="form-actions">
                  <button
                    type="button"
                    className="button"
                    onClick={() => openApprovalDialog(askCommand)}
                    disabled={!policyAllows('create_approval')}
                  >
                    {t('task.approvalDialogTitle')}
                  </button>
                  <PolicyStatus action="create_approval" />
                </div>
                {approvalDone ? (
                  <p className="muted">{t('task.approvalDoneNote')}</p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <p className="muted">{t('task.noCommands')}</p>
        )}

        {secondaryCommands.length > 0 ? (
          <details className="integration-details">
            <summary>{t('task.moreActions')}</summary>
            <p className="hint">{t('task.moreActionsHint')}</p>
            <label className="field">
              <span>
                {t('common.reason')} ({t('common.optional')})
              </span>
              <input
                value={moreReason}
                onChange={(event) => setMoreReason(event.target.value)}
              />
            </label>
            <div className="form-actions">
              {secondaryCommands.map((command) => (
                <div key={command} className="policy-action">
                  <button
                    type="button"
                    className="button"
                    onClick={() =>
                      void executeCommand(command, { reason: moreReason })
                    }
                    disabled={
                      !policyAllows(command) || pendingCommand !== null
                    }
                  >
                    {t(`command.${command}` as TranslationKey)}
                  </button>
                  <PolicyStatus action={command} />
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </section>

      <TaskStaffing key={task.id + ':' + task.version} task={task} nameFor={nameFor} reload={reload} projectRole={projectRole}/>
      <section className="card">
        <h3>{t('task.details')}</h3>
        <dl className="meta-grid taskpanel-meta">
          <div>
            <dt>{t('task.assignee')}</dt>
            <dd>{nameFor(task.team?.coder ?? task.assignee_participant_id)}</dd>
          </div>
          <div>
            <dt>{t('task.reporter')}</dt>
            <dd>{nameFor(task.created_by)}</dd>
          </div>
          <div>
            <dt>{t('task.reviewer')}</dt>
            <dd className="muted">{task.team?.reviewer ? nameFor(task.team.reviewer) : t('task.reviewerNotSet')}</dd>
          </div>
          <div>
            <dt>
              {t('task.processLevel')}{' '}
              <HelpHint text={t('task.processLevelHelp')} />
            </dt>
            <dd>
              {t(`formality.${task.formality}` as TranslationKey)}
            </dd>
          </div>
          <div>
            <dt>{t('task.attempts')}</dt>
            {/* Число попыток не подменяется длиной сдач (CR-11): сервер
                не отдаёт историю выполнений задачи. */}
            <dd className="muted">{t('task.attemptsUnknown')}</dd>
          </div>
          <div>
            <dt>{t('task.watching')}</dt>
            <dd className="muted">{t('task.watchingNotConnected')}</dd>
          </div>
          <div>
            <dt>{t('task.created')}</dt>
            <dd>
              {task.created_at
                ? new Date(task.created_at).toLocaleString()
                : '—'}
            </dd>
          </div>
          <div>
            <dt>{t('task.updated')}</dt>
            <dd>
              {task.updated_at
                ? new Date(task.updated_at).toLocaleString()
                : '—'}
            </dd>
          </div>
        </dl>
        <p className="hint">{t('task.linksNote')}</p>
      </section>
    </>
  );

  const activityTab = (
    <section className="card">
      <h3>{t('task.events')}</h3>
      {events.length === 0 ? (
        <p className="muted">{t('task.eventsEmpty')}</p>
      ) : (
        <ul className="event-list">
          {events.map((event) => (
            <li key={event.id} className="event-item">
              <div className="event-head">
                <strong>{event.command}{event.spec_revision_id && ` · #${revisions.find((item) => item.id === event.spec_revision_id)?.number ?? '—'}`}</strong>
                <span className="muted">
                  {event.at ? new Date(event.at).toLocaleString() : '—'}
                </span>
              </div>
              <div className="muted event-meta">
                {nameFor(event.actor_participant_id)} · {event.from_state ?? '—'} → {event.to_state} · v
                {event.version_before} → v{event.version_after}
              </div>
              {event.reason ? (
                <div className="muted">
                  {t('task.reason')}: {event.reason}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const resultsTab = (
    <>
      <section className="card">
        <h3>{t('task.submissionsList')}</h3>
        <ErrorBanner message={submissionError} />
        {submissionDone ? (
          <p className="muted">{t('task.submissionCreated')}</p>
        ) : null}
        {canOpenSubmit ? (
          <>
            {revisions.length === 0 ? (
              <p className="muted">{t('task.specLatestMissingHint')}</p>
            ) : null}
            {submitAssignedElsewhere ? (
              <p className="muted">{t('task.submissionOnlyAssignee')}</p>
            ) : null}
            {submissions.some(
              (item) => item.created_by === session?.participant.id,
            ) ? (
              <p className="muted">{t('task.submissionRepeatedNote')}</p>
            ) : null}
            <div className="form-actions">
              <button
                type="button"
                className="button primary"
                onClick={openSubmitDialog}
                disabled={submitBlockedByPolicy || submitAssignedElsewhere}
              >
                {t('task.submitResult')}
              </button>
              {submitBlockedByPolicy ? (
                <PolicyStatus action="create_submission" />
              ) : null}
            </div>
          </>
        ) : (
          <p className="muted">{t('task.submissionState')}</p>
        )}

        {submissions.length === 0 ? (
          <p className="muted">{t('task.submissionsEmpty')}</p>
        ) : (
          <ul className="spec-list">
            {submissions.map((item) => (
              <li key={item.id} className="spec-item">
                <div className="spec-head">
                  <strong>{item.summary}</strong>
                  {(item.team_revision ?? 0) !== (task.team_revision ?? 0) && <small>{t('staff.history')}</small>}
                  <span className="muted">
                    {item.created_at
                      ? new Date(item.created_at).toLocaleString()
                      : '—'}
                  </span>
                </div>
                <div className="muted">
                  {t('task.submissionAuthor')}: {submissionAuthorLabel(item)}
                  {item.on_behalf_of && <p>{t('mgt03.reportOnBehalf')} · {nameFor(item.on_behalf_of)}</p>}
                </div>
                {typeof item.payload.report_markdown === 'string' && <MarkdownView source={item.payload.report_markdown} />}
                <SubmissionFacts item={item} revisions={revisions}
                  onCi={(item.team_revision ?? 0) === (task.team_revision ?? 0) && policyAllows('create_evidence') ? async (key) => {
                    await client.verifyCiEvidence(task.id, item.id, key);
                    if (scopeMatches(scope)) await reload();
                  } : undefined}
                  executor={item.executor_participant_id ? nameFor(item.executor_participant_id) : null} />
                {reviewDoneFor === item.id ? (
                  <div className="muted">{t('task.review')} ✓</div>
                ) : null}
                <TaskResultDecision task={task} item={item} nameFor={nameFor} reload={reload}
                  canAccept={task.state === 'in_review' && !task.archived && policyAllows('approve') &&
                    (item.team_revision ?? 0) === (task.team_revision ?? 0) &&
                    (!task.approved_spec_revision_id || task.approved_spec_revision_id === item.spec_revision_id) &&
                    (item.executor_participant_id ?? item.created_by) !== session?.participant.id} />
                {(item.team_revision ?? 0) === (task.team_revision ?? 0) && item.created_by !== session?.participant.id &&
                 item.executor_participant_id !== session?.participant.id ? (
                  <div className="form-actions">
                    <button
                      type="button"
                      className="button"
                      onClick={() => openReviewDialog(item)}
                      disabled={
                        !policyAllows('create_review') || savingReview ||
                        (!!item.assigned_reviewer_id && item.assigned_reviewer_id !== session?.participant.id)
                      }
                    >
                      {t('task.reviewAction')}
                    </button>
                    <PolicyStatus action="create_review" />
                  </div>
                ) : (
                  <div className="muted">{t('task.reviewOwnNote')}</div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h3>{t('task.evidence')}</h3>
        <HelpHint text={t('task.evidenceHint')} />
        <ErrorBanner message={evidenceError} />
        {evidenceDone ? (
          <p className="muted">{t('task.evidenceAdded')}</p>
        ) : null}
        {!submissions.some((item) => item.evidence !== undefined) && (
          <p className="muted">{t('task.evidenceListUnavailable')}</p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="button"
            onClick={openEvidenceDialog}
            disabled={!policyAllows('create_evidence') || savingEvidence}
          >
            {t('task.evidenceAdd')}
          </button>
          <PolicyStatus action="create_evidence" />
        </div>
      </section>

      <GitPanel taskId={task.id} projectId={task.project_id} />
    </>
  );

  const runsTab = <section className="card stack">
    <h3>{t('structure.execution')}</h3>
    {executionError ? <p role="alert">{t('structure.executionUnavailable')}</p>
      : !execution ? <LoadingState label={t('common.loading')} />
      : execution.runs.length === 0 ? <EmptyState description={t('structure.noRuns')} />
      : <ul className="event-list">{execution.runs.map(run => <li className="event-item" key={run.id}>
        <strong>{run.kind === 'external' ? t('structure.externalRun') : t('structure.manualRun')}</strong>
        <div className="muted">{new Date(run.started_at).toLocaleString()}
          {run.finished_at && ` · ${new Date(run.finished_at).toLocaleString()}`}{run.outcome && ` · ${run.outcome}`}</div>
      </li>)}</ul>}
  </section>;

  const linksTab = <TaskRelations key={task.id} task={task} members={members ?? []}
    canWrite={!task.archived && ['owner', 'admin', 'member'].includes(projectRole)}
    nameFor={nameFor} reload={reload} />;

  return (
    <div className="stack taskpanel">
      <div className="taskpanel-head">
        <span className="task-card-number">
          {t('task.number')} #{task.number}
        </span>
        <h2>{task.title}</h2>
        <div className="chips">
          <StateBadge state={task.state} />
          {execution && !executionError && <span className="chip">{t(`structure.execution.${execution.state}`)}</span>}
          <span className={`chip risk-${task.risk}`}>
            {t('task.risk')}: {t(`risk.${task.risk}` as TranslationKey)}
          </span>
          <span className="chip">
            {t('task.autonomy')}:{' '}
            {t(`autonomy.${task.autonomy}` as TranslationKey)}
          </span>
          <span className="chip">
            {t('task.formality')}:{' '}
            {t(`formality.${task.formality}` as TranslationKey)}
          </span>
          <span className="chip">
            {t('task.version')} {task.version}
          </span>
          <span className="chip">{t('task.live')}</span>
        </div>
        <div className="row wrap">
          <Link className="link" to={`/projects/${task.project_id}/board`}>
            {t('task.goToBoard')}
            {projectName ? ` · ${projectName}` : ''}
          </Link>
        </div>
        {/* Голосование за задачи больше не отдельный параллельный механизм
            на карточке (CR-10): история голосов сохраняется на сервере, а
            канонический UX голосований/Пульса утверждается отдельно. */}
        {execution && !executionError && (execution.blocked_by.length > 0 || execution.blockers.length > 0) &&
          <div className="notice" role="status">
            {execution.blocked_by.length > 0 && <p>{t('mgbatch.blockedBy')} {execution.blocked_by.map(id =>
              <Link className="link" key={id} to={`/tasks/${id}`}>{id.slice(0, 8)} </Link>)}</p>}
            {execution.blockers.map(blocker => <div key={blocker.id} className="row wrap">
              <p>{blocker.reason}</p>
              {execution.assignment_id && ['owner', 'admin'].includes(projectRole) && <button className="button"
                type="button" onClick={() => {
                  setResolveBlocker(blocker.id); setBlockerError(''); setBlockerComment('');
                }}>{t('structure.resolveBlocker')}</button>}
            </div>)}
          </div>}
        <ErrorBanner message={loadError} />
      </div>

      <Tabs
        tabs={TABS.filter((entry) => entry.id !== 'management' || projectRole === 'owner'
          || projectLeadId === session?.participant.id).map((entry) => ({ id: entry.id, label: t(entry.labelKey) }))}
        active={tab}
        onChange={setTab}
        ariaLabel={t('task.title')}
      />

      {tab === 'overview' ? overviewTab : null}
      {tab === 'spec' && <TaskSpecification key={task.id} task={task} revisions={revisions} events={events}
        owner={projectRole === 'owner'} nameFor={nameFor} reload={reload}
        canEdit={!task.archived && policyAllows('spec_revision')}
        onEdit={(revision) => openSpecDialog(revision, true)} />}
      {tab === 'management' && (projectRole === 'owner' || projectLeadId === session?.participant.id)
        && <>
          {projectRole === 'owner' && task.state === 'in_progress' && task.approved_spec_revision_id &&
            execution?.assignment_id &&
            <TaskAssignmentPackage key={execution.assignment_id} taskId={task.id} taskNumber={task.number} reload={reload} />}
          <StrategyChat key={task.id} taskId={task.id} project={{ id: task.project_id }} onApplied={() => void reload()} />
        </>}
      {tab === 'activity' ? activityTab : null}
      {tab === 'results' ? resultsTab : null}
      {tab === 'runs' ? runsTab : null}
      {tab === 'links' ? linksTab : null}

      <Dialog open={!!resolveBlocker} onClose={() => setResolveBlocker(undefined)}
        title={t('structure.resolveBlocker')}>
        <form className="form" onSubmit={async event => {
          event.preventDefault();
          if (!resolveBlocker || !execution?.assignment_id || !blockerComment.trim() || closingBlocker) return;
          setClosingBlocker(true);
          setBlockerError('');
          try {
            await client.resolveAssignmentBlocker(task.project_id, execution.assignment_id, resolveBlocker, blockerComment.trim());
            if (scopeMatches(scope)) {
              setResolveBlocker(undefined);
              await reload();
            }
          } catch (error) {
            if (scopeMatches(scope)) setBlockerError(describeApiError(error, t).message);
          } finally {
            if (scopeMatches(scope)) setClosingBlocker(false);
          }
        }}>
          <label>{t('structure.blockerResolution')} <textarea value={blockerComment} required maxLength={20000}
            onChange={event => setBlockerComment(event.target.value)} /></label>
          {blockerError && <p role="alert">{blockerError}</p>}
          <button type="submit" className="button primary" disabled={closingBlocker || !blockerComment.trim()}>
            {t('structure.resolveBlocker')}
          </button>
        </form>
      </Dialog>

      {/* Диалоги предметных действий (CR-11). */}

      <Dialog
        open={specDialogOpen}
        onClose={closeSpecDialog}
        title={t('task.newRevisionTitle')}
      >
        <form className="form" onSubmit={onAddSpec}>
          <p className="muted">{t(task.spec_state || useSpecWorkflow ? 'mgt02.draftHint' : 'task.newRevisionHint')}</p>
          <ErrorBanner message={specError} />
          {specError && task.version !== specVersion && <button type="button" className="button"
            onClick={() => {
              if (window.confirm(t('mgt02.useNewBase'))) { setSpecVersion(task.version); setSpecError(null); }
            }}>{t('mgt02.rebaseDraft')}</button>}
          <FormField label={t('task.specBody')} htmlFor="task-spec-body">
            <textarea
              id="task-spec-body"
              value={specBody}
              onChange={(event) => setSpecBody(event.target.value)}
              rows={6}
              required
            />
          </FormField>
          <CriteriaEditor value={draftCriteria} onChange={setDraftCriteria} />
          <div className="form-actions">
            <button
              type="submit"
              className="button primary"
              disabled={addingSpec || !specBody.trim() || draftCriteria.some((c) => !c.title.trim())}
            >
              {addingSpec ? t('task.addingSpec') : t('task.addSpec')}
            </button>
            <button
              type="button"
              className="button"
              onClick={closeSpecDialog}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={submitDialogOpen}
        onClose={() => setSubmitDialogOpen(false)}
        title={t('task.submitResultTitle')}
      >
        <form className="form" onSubmit={onCreateSubmission}>
          <p className="muted">{t('task.submitResultHint')}</p>
          {submitForExecutor && task.assignee_participant_id && <p>{t('mgt03.reportOnBehalf')} · {nameFor(task.assignee_participant_id)}</p>}
          <ErrorBanner message={submissionError} />
          <FormField label={t('task.submissionSummary')} htmlFor="task-submission-summary">
            <textarea
              id="task-submission-summary"
              value={submissionSummary}
              onChange={(event) => setSubmissionSummary(event.target.value)}
              rows={3}
              required
            />
          </FormField>
          <FormField label={t('mgt03.reportMarkdown')} htmlFor="task-submission-report">
            <textarea id="task-submission-report" value={submissionReport} maxLength={30000}
              onChange={(event) => setSubmissionReport(event.target.value)} rows={6} />
          </FormField>
          <FormField
            label={t('task.submissionLinks')}
            htmlFor="task-submission-links"
            hint={t('task.submissionLinksHint')}
          >
            <textarea
              id="task-submission-links"
              value={submissionLinks}
              onChange={(event) => setSubmissionLinks(event.target.value)}
              rows={2}
            />
          </FormField>
          <details className="integration-details">
            <summary>{t('task.submissionAdvanced')}</summary>
            <p className="hint">{t('task.submissionAdvancedHint')}</p>
            <FormField
              label={t('task.submissionPayload')}
              htmlFor="task-submission-payload"
            >
              <textarea
                id="task-submission-payload"
                value={submissionPayload}
                onChange={(event) => setSubmissionPayload(event.target.value)}
                rows={3}
                placeholder="{}"
              />
            </FormField>
          </details>
          <div className="form-actions">
            <button
              type="submit"
              className="button primary"
              disabled={savingSubmission || !submissionSummary.trim()}
            >
              {savingSubmission ? t('common.saving') : t('task.createSubmission')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => setSubmitDialogOpen(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={reviewTarget !== null}
        onClose={() => setReviewTarget(null)}
        title={t('task.reviewDialogTitle')}
      >
        {reviewTarget ? (
          <form className="form" onSubmit={onCreateReview}>
            <p className="muted">
              {t('task.submission')}: {reviewTarget.summary}
            </p>
            <SubmissionFacts key={reviewTarget.id} item={reviewTarget} revisions={revisions}
              executor={reviewTarget.executor_participant_id ? nameFor(reviewTarget.executor_participant_id) : null} />
            <ErrorBanner message={reviewError} />
            <FormField label={t('task.reviewVerdict')} htmlFor="task-review-verdict">
              <select
                id="task-review-verdict"
                value={reviewVerdict}
                onChange={(event) =>
                  setReviewVerdict(event.target.value as ReviewVerdict)
                }
              >
                <option value="approve">{t('task.verdictApprove')}</option>
                <option value="request_changes">
                  {t('task.verdictRequestChanges')}
                </option>
                <option value="reject">{t('task.verdictReject')}</option>
              </select>
            </FormField>
            <FormField label={t('task.reviewComment')} htmlFor="task-review-comment">
              <input
                id="task-review-comment"
                value={reviewComment}
                onChange={(event) => setReviewComment(event.target.value)}
              />
            </FormField>
            <div className="form-actions">
              <button
                type="submit"
                className="button primary"
                disabled={savingReview}
              >
                {savingReview ? t('common.saving') : t('task.createReview')}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => setReviewTarget(null)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        ) : null}
      </Dialog>

      <Dialog
        open={approvalCommand !== null}
        onClose={() => setApprovalCommand(null)}
        title={t('task.approvalDialogTitle')}
      >
        {approvalCommand ? (
          <form className="form" onSubmit={onCreateApproval}>
            <p className="muted">
              {t('task.approvalForAction')}:{' '}
              <strong>
                {t(`command.${approvalCommand}` as TranslationKey)}
              </strong>
              {decisionFor(approvalCommand)?.reason_code
                ? ` · ${decisionFor(approvalCommand)?.reason_code}`
                : null}
            </p>
            <p className="hint">
              {t('task.approvalKindRiskHelp')}{' '}
              <HelpHint text={t('task.approvalKindRiskHelp')} />
            </p>
            <ErrorBanner message={approvalError} />
            <FormField label={t('task.approvalDecision')} htmlFor="task-approval-decision">
              <select
                id="task-approval-decision"
                value={approvalDecision}
                onChange={(event) =>
                  setApprovalDecision(event.target.value as ApprovalDecision)
                }
              >
                <option value="approve">{t('task.approvalApprove')}</option>
                <option value="reject">{t('task.approvalReject')}</option>
              </select>
            </FormField>
            <FormField
              label={t('task.approvalComment')}
              htmlFor="task-approval-comment"
            >
              <input
                id="task-approval-comment"
                value={approvalComment}
                onChange={(event) => setApprovalComment(event.target.value)}
              />
            </FormField>
            <div className="form-actions">
              <button
                type="submit"
                className="button primary"
                disabled={savingApproval}
              >
                {savingApproval ? t('common.saving') : t('task.createApproval')}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => setApprovalCommand(null)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        ) : null}
      </Dialog>

      <Dialog
        open={evidenceDialogOpen}
        onClose={() => setEvidenceDialogOpen(false)}
        title={t('task.evidenceDialogTitle')}
      >
        <form className="form" onSubmit={onCreateEvidence}>
          <ErrorBanner message={evidenceError} />
          {submissions.length > 0 && (
            <label className="field">{t('task.submission')}
              <select value={evidenceSubmission} onChange={(e) => {
                setEvidenceSubmission(e.target.value);
                setCriterion('');
                setOutcome('not_run');
              }}>
                <option value="">{t('facts.taskOnly')}</option>
                {submissions.map((s) => (
                  <option value={s.id} key={s.id}>{s.summary} · {s.id.slice(0, 8)}</option>
                ))}
              </select>
            </label>
          )}
          {evidenceSubmission && (
            <>
              {Boolean(evidenceSpec?.criteria?.length) && (
                <label className="field">{t('task.criteria')}
                  <select value={criterion} required onChange={(e) => setCriterion(e.target.value)}>
                    <option value="">—</option>
                    {evidenceSpec?.criteria?.map((c) => (
                      <option key={c.key} value={c.key}>{c.title}</option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field">{t('facts.outcome')}
                <select value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
                  {(['not_run', 'passed', 'failed'] as const).map((value) =>
                    <option key={value} value={value}>{t(`facts.${value}`)}</option>)}
                </select>
              </label>
            </>
          )}
          <FormField label={t('task.evidenceKind')} htmlFor="task-evidence-kind">
            <select
              id="task-evidence-kind"
              value={evidenceKind}
              onChange={(event) => setEvidenceKind(event.target.value)}
            >
              {EVIDENCE_KINDS.map((kind) => (
                <option key={kind.value} value={kind.value}>
                  {t(kind.labelKey)}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label={t('task.evidenceText')} htmlFor="task-evidence-text">
            <input
              id="task-evidence-text"
              value={evidenceText}
              onChange={(event) => setEvidenceText(event.target.value)}
              required
            />
          </FormField>
          <div className="form-actions">
            <button
              type="submit"
              className="button primary"
              disabled={savingEvidence || !evidenceText.trim()}
            >
              {savingEvidence ? t('common.saving') : t('task.createEvidence')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => setEvidenceDialogOpen(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      </Dialog>

      {/* Явный выбор исполнителя перед переводом в работу (CR-13/CR-11). */}
      <Dialog
        open={assigneePickOpen}
        onClose={() => setAssigneePickOpen(false)}
        title={t('task.assigneeDialogTitle')}
      >
        <div className="stack">
          <p className="muted">{t('task.assigneeDialogText')}</p>
          {membersError ? (
            <p className="notice" role="alert">
              {membersError}
            </p>
          ) : members === null ? (
            <p className="muted">{t('common.loading')}</p>
          ) : (
            <FormField label={t('task.assignee')} htmlFor="task-start-assignee">
              <select
                id="task-start-assignee"
                value={pickedAssignee}
                onChange={(event) => setPickedAssignee(event.target.value)}
              >
                <option value="">{t('board.assigneeNone')}</option>
                {Array.from(new Set(members.filter(m => !m.archived && m.role !== 'viewer').map((m) => m.participant_id))).map(
                  (id) => (
                    <option key={id} value={id}>
                      {nameFor(id)}
                    </option>
                  ),
                )}
              </select>
            </FormField>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="button primary"
              disabled={members === null || !pickedAssignee}
              onClick={() => void confirmStart()}
            >
              {t('command.start')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => setAssigneePickOpen(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
