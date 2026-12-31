import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { priorities } from '../components/Staffing';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import {
  TASK_STATES,
  type Project,
  type ProjectMember,
  type Direction,
  type Task,
  type TaskCommand,
  type TaskProposal,
  type TaskState,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import {
  DirectionDialog, NO_DIRECTION, readPreference, savePreference, TASK_STATE_LABEL,
  TaskTree, useTaskStructure,
} from '../components/TaskTree';
import { formatDate } from '../app/dates';
import { ErrorBanner } from '../components/ErrorBanner';
import {
  TaskCreateDialog,
  creationLaneSupported,
  type TaskCreateOutcome,
  type TaskCreatePayload,
} from '../components/TaskCreateDialog';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  FormField,
  LoadingState,
  SearchInput,
  Tabs,
  cx,
} from '../shared/ui';

export const STATE_LABEL = TASK_STATE_LABEL;

const LANE_LABEL = STATE_LABEL;

const RISKS = ['low', 'medium', 'high', 'critical'] as const;

/**
 * Допустимые переходы между колонками: drag-and-drop и альтернативное меню
 * запрашивают у сервера одну и ту же команду с expected_version.
 */
export const MOVE_RULES: Record<
  TaskState,
  Array<{ target: TaskState; command: TaskCommand }>
> = {
  idea: [{ target: 'planned', command: 'plan' }],
  planned: [
    { target: 'in_progress', command: 'start' },
    { target: 'idea', command: 'reopen' },
  ],
  in_progress: [
    { target: 'in_review', command: 'submit_review' },
    { target: 'planned', command: 'reopen' },
  ],
  in_review: [
    { target: 'done', command: 'approve' },
    { target: 'in_progress', command: 'request_changes' },
  ],
  done: [{ target: 'in_progress', command: 'reopen' }],
};

export function moveRuleFor(
  from: TaskState,
  target: TaskState,
): { target: TaskState; command: TaskCommand } | null {
  return MOVE_RULES[from]?.find((rule) => rule.target === target) ?? null;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

export interface BoardViewProps {
  tasks: Task[];
  nameFor?: (id: string | null) => string;
  pendingMoveId?: string | null;
  onRequestMove?: (task: Task, target: TaskState) => void;
  onLaneCreate?: (state: TaskState) => void;
  view?: 'kanban' | 'list';
  onOpenTask?: (task: Task) => void;
  directionNames?: ReadonlyMap<string, string>;
}

export function BoardView({
  tasks,
  nameFor = (id) => (id ? shortId(id) : '—'),
  pendingMoveId,
  onRequestMove,
  onLaneCreate,
  view = 'kanban',
  onOpenTask,
  directionNames,
}: BoardViewProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [dragOver, setDragOver] = useState<TaskState | null>(null);
  const dragTaskId = useRef<string | null>(null);

  const openTask = useCallback(
    (task: Task) => {
      if (onOpenTask) {
        onOpenTask(task);
        return;
      }
      navigate(`/tasks/${task.id}`);
    },
    [navigate, onOpenTask],
  );

  const handleDragStart = useCallback((task: Task, event: DragEvent) => {
    dragTaskId.current = task.id;
    try {
      event.dataTransfer.setData('text/plain', task.id);
    } catch {
      // Some environments do not provide dataTransfer; the ref keeps the id.
    }
  }, []);

  const handleDrop = useCallback(
    (target: TaskState, event: DragEvent) => {
      event.preventDefault();
      setDragOver(null);
      let id: string | null = null;
      try {
        id = event.dataTransfer.getData('text/plain');
      } catch {
        id = null;
      }
      const task = tasks.find((item) => item.id === (id || dragTaskId.current));
      dragTaskId.current = null;
      if (!task) {
        return;
      }
      if (task.state === target) {
        return;
      }
      const rule = moveRuleFor(task.state, target);
      if (!rule) {
        onRequestMove?.(task, target);
        return;
      }
      onRequestMove?.(task, rule.target);
    },
    [onRequestMove, tasks],
  );

  const moveTargets = useCallback(
    (task: Task) => MOVE_RULES[task.state] ?? [],
    [],
  );

  if (view === 'list') {
    return (
      <BoardListView
        tasks={tasks}
        nameFor={nameFor}
        onOpen={openTask}
        directionNames={directionNames}
      />
    );
  }
  return (
    <div className="board" data-testid="board">
      {TASK_STATES.map((state) => {
        const laneTasks = tasks.filter((task) => task.state === state);
        // Создание доступно только в колонках, которые сервер принимает
        // (CR-13); остальные колонки пополняются переходами с карточки.
        const canCreateHere = onLaneCreate && creationLaneSupported(state);
        return (
          <section
            className={cx('lane', dragOver === state && 'drag-over')}
            key={state}
            aria-label={t(LANE_LABEL[state])}
            data-testid={`lane-${state}`}
            onDragOver={(event) => event.preventDefault()}
            onDragEnter={() => setDragOver(state)}
            onDragLeave={() =>
              setDragOver((current) => (current === state ? null : current))
            }
            onDrop={(event) => handleDrop(state, event)}
          >
            <h2>
              <span>{t(LANE_LABEL[state])}</span>
              <span className="lane-head-actions">
                <span className="lane-count">{laneTasks.length}</span>
                {canCreateHere ? (
                  <button
                    type="button"
                    className="lane-add"
                    aria-label={`${t('board.newTask')} — ${t(LANE_LABEL[state])}`}
                    onClick={() => onLaneCreate(state)}
                  >
                    +
                  </button>
                ) : null}
              </span>
            </h2>
            <div className="lane-body">
              {laneTasks.length === 0 ? (
                <div className="lane-empty muted">{t('board.empty')}</div>
              ) : (
                <ul className="task-list">
                  {laneTasks.map((task) => {
                    const moveOptions = moveTargets(task);
                    return (
                      <li key={task.id}>
                        <div
                          className={cx(
                            'task-card',
                            'click',
                            pendingMoveId === task.id && 'pending',
                          )}
                          role="button"
                          tabIndex={0}
                          draggable={pendingMoveId !== task.id}
                          aria-label={`#${task.number} ${task.title}`}
                          onDragStart={(event) => handleDragStart(task, event)}
                          onClick={(event) => {
                            const target = event.target as HTMLElement;
                            if (
                              target !== event.currentTarget &&
                              target.closest('button, select, a, input')
                            ) {
                              return;
                            }
                            openTask(task);
                          }}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) {
                              return;
                            }
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              openTask(task);
                            }
                          }}
                        >
                          <span className="task-card-number">
                            #{task.number}
                          </span>
                          <small>{t(priorities[task.priority ?? 'normal'])} · {t('staff.complexity')} {task.complexity ?? 1}</small>
                          <span className="task-card-title">{task.title}</span>
                          <span className="task-card-meta">
                            <span className={`chip risk-${task.risk}`}>
                              {t(`risk.${task.risk}` as TranslationKey)}
                            </span>
                            <span className="chip">
                              {nameFor(task.team?.coder ?? task.assignee_participant_id)}
                            </span>
                            {pendingMoveId === task.id ? (
                              <span className="chip chip-pending">
                                {t('board.movePending')}
                              </span>
                            ) : null}
                          </span>
                          {onRequestMove && moveOptions.length > 0 ? (
                            <select
                              className="move-select"
                              aria-label={`${t('board.move')} (#${task.number})`}
                              value=""
                              disabled={pendingMoveId === task.id}
                              onClick={(event) => event.stopPropagation()}
                              onChange={(event) => {
                                const target = event.target
                                  .value as TaskState;
                                if (!target) {
                                  return;
                                }
                                const rule = moveRuleFor(task.state, target);
                                if (rule) {
                                  onRequestMove(task, rule.target);
                                }
                              }}
                            >
                              <option value="">{t('board.move')}</option>
                              {moveOptions.map((option) => (
                                <option key={option.target} value={option.target}>
                                  {t(LANE_LABEL[option.target])}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function BoardListView({
  tasks,
  nameFor,
  onOpen,
  directionNames,
}: {
  tasks: Task[];
  nameFor: (id: string | null) => string;
  onOpen: (task: Task) => void;
  directionNames?: ReadonlyMap<string, string>;
}) {
  const { t, lang } = useI18n();

  return (
    <DataTable<Task>
      ariaLabel={t('board.heading')}
      getRowId={(task) => task.id}
      minWidth={640}
      onRowClick={onOpen}
      emptyMessage={<span className="empty">{t('board.empty')}</span>}
      columns={[
        {
          key: 'id',
          header: t('board.colId'),
          sortValue: (task) => task.number,
          render: (task) => <span className="muted">#{task.number}</span>,
        },
        {
          key: 'title',
          sortValue: task => task.title,
          header: t('board.colTitle'),
          render: (task) => (
            <>
              <Link className="link" to={`/tasks/${task.id}`}
                onClick={(event) => event.stopPropagation()}>{task.title}</Link>
              {directionNames && <small className="task-list-direction">
                {directionNames.get(task.direction_id ?? NO_DIRECTION) ?? t('structure.none')}
              </small>}
            </>
          ),
        },
        {
          key: 'state',
          header: t('board.colState'),
          sortValue: (task) => t(STATE_LABEL[task.state]),
          render: (task) => (
            <span className="chip">{t(STATE_LABEL[task.state])}</span>
          ),
        },
        {
          key: 'priority', header: t('staff.priority'),
          sortValue: task => Object.keys(priorities).indexOf(task.priority ?? 'normal'),
          render: task => t(priorities[task.priority ?? 'normal']),
        },
        {
          key: 'complexity', header: t('staff.complexity'),
          sortValue: task => task.complexity ?? 1,
          render: task => task.complexity ?? 1,
        },
        {
          key: 'risk',
          header: t('board.colRisk'),
          sortValue: (task) => t(`risk.${task.risk}` as TranslationKey),
          render: (task) => (
            <span className={`chip risk-${task.risk}`}>
              {t(`risk.${task.risk}` as TranslationKey)}
            </span>
          ),
        },
        {
          key: 'assignee',
          header: t('board.colAssignee'),
          sortValue: (task) => nameFor(task.team?.coder ?? task.assignee_participant_id),
          render: (task) => nameFor(task.team?.coder ?? task.assignee_participant_id),
        },
        {
          key: 'updated',
          header: t('board.colUpdated'),
          sortValue: (task) => task.updated_at ?? '',
          render: (task) => formatDate(task.updated_at, lang),
        },
      ]}
      rows={tasks}
    />
  );
}

interface ProposalsSectionProps {
  projectId: string;
}

// Единственный действующий путь approve/reject предложений задач (CR-09):
// принятие из Пульса и «Моих дел» ещё не подключено, поэтому секция остаётся
// рабочей до появления канонического пути. Оформление компактное.
function ProposalsSection({ projectId }: ProposalsSectionProps) {
  const { t } = useI18n();
  const client = useApiClient();
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${projectId}`;

  const [proposals, setProposals] = useState<TaskProposal[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    proposalId: string;
    text: string;
    taskId: string | null;
    taskNumber: number | null;
  } | null>(null);

  // Смена проекта сбрасывает предложения и ошибки (CR-03).
  useEffect(() => {
    setProposals(null);
    setLoadError(null);
    setActionError(null);
    setNotice(null);
    setDecidingId(null);
  }, [projectId]);

  const loadProposals = useCallback(async () => {
    const attempt = enter(scope);
    try {
      const loaded = await client.listTaskProposals(projectId, 'open');
      if (!isLive(scope, attempt)) {
        return;
      }
      setProposals(loaded);
      setLoadError(null);
    } catch (err) {
      if (!isLive(scope, attempt)) {
        return;
      }
      setProposals([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [client, projectId, t, enter, isLive, scope]);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  async function decide(proposal: TaskProposal, decision: 'approve' | 'reject') {
    if (!scopeMatches(scope)) {
      return;
    }
    setDecidingId(proposal.id);
    setActionError(null);
    setNotice(null);
    try {
      const result =
        decision === 'approve'
          ? await client.approveTaskProposal(proposal.id)
          : await client.rejectTaskProposal(proposal.id);
      if (!scopeMatches(scope)) {
        return;
      }
      setNotice({
        proposalId: proposal.id,
        text:
          decision === 'approve'
            ? t('taskProposals.approved')
            : t('taskProposals.rejected'),
        taskId: result.task?.id ?? result.proposal.created_task_id ?? null,
        taskNumber: result.task?.number ?? null,
      });
      await loadProposals();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setActionError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setDecidingId(null);
      }
    }
  }

  return (
    <details className="panel proposals" data-testid="proposals-panel">
      <summary>
        {t('board.proposalsTitle')}
        {proposals && proposals.length > 0 ? (
          <span className="lane-count">{proposals.length}</span>
        ) : null}
      </summary>
      <div className="proposals-body">
        <ErrorBanner message={loadError} />
        <ErrorBanner message={actionError} />
        {proposals === null ? (
          <LoadingState label={t('common.loading')} />
        ) : proposals.length === 0 && !loadError ? (
          <EmptyState description={t('taskProposals.empty')} />
        ) : (
          <ul className="event-list">
            {proposals.map((proposal) => (
              <li key={proposal.id} className="event-item">
                <div className="event-head">
                  <strong>{proposal.title}</strong>
                  <span className="chip">{proposal.status}</span>
                </div>
                {proposal.description ? (
                  <p className="muted proposal-desc">{proposal.description}</p>
                ) : null}
                <div className="policy-action">
                  <span className={`chip risk-${proposal.risk}`}>
                    {t(`risk.${proposal.risk}` as TranslationKey)}
                  </span>
                  <span className="chip">
                    {t(`autonomy.${proposal.autonomy}` as TranslationKey)}
                  </span>
                  <span className="chip">
                    {t(`formality.${proposal.formality}` as TranslationKey)}
                  </span>
                  <span className="muted">
                    {proposal.created_at
                      ? new Date(proposal.created_at).toLocaleString()
                      : '—'}
                  </span>
                </div>
                {proposal.source_refs.length > 0 ? (
                  <div className="event-meta muted">
                    {t('taskProposals.sources')}:{' '}
                    {proposal.source_refs
                      .map((ref) =>
                        typeof ref.key === 'string' ? ref.key : JSON.stringify(ref),
                      )
                      .join(', ')}
                  </div>
                ) : null}
                {notice?.proposalId === proposal.id ? (
                  <div className="notice" role="status">
                    {notice.text}
                    {notice.taskId ? (
                      <>
                        {' '}
                        <Link
                          className="link"
                          to={`/tasks/${notice.taskId}`}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {notice.taskNumber !== null
                            ? `#${notice.taskNumber}`
                            : `#${notice.taskId.slice(0, 8)}`}
                        </Link>
                      </>
                    ) : null}
                  </div>
                ) : null}
                <div className="form-actions">
                  <Button
                    variant="primary"
                    pending={decidingId === proposal.id}
                    onClick={() => void decide(proposal, 'approve')}
                  >
                    {t('taskProposals.approve')}
                  </Button>
                  <Button
                    pending={decidingId === proposal.id}
                    onClick={() => void decide(proposal, 'reject')}
                  >
                    {t('taskProposals.reject')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

export function Board({ projectIdOverride }: { projectIdOverride?: string } = {}) {
  const params = useParams<{ projectId: string }>();
  const projectId = projectIdOverride ?? params.projectId;
  return <ProjectBoard key={projectId ?? ''} projectId={projectId} showProject={!!projectIdOverride} />;
}

function ProjectBoard({ projectId, showProject }: { projectId?: string; showProject: boolean }) {
  const { t } = useI18n();
  const client = useApiClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const participant = useAuth().session?.participant.id ?? '';
  const key = `apptrek.board.${participant}.${projectId ?? ''}`;
  const preferred = useMemo(() => readPreference<Record<string, string>>(key, {}), [key]);
  const filter = (name: string) => searchParams.get(name) ?? preferred[name] ?? '';
  const chosenView = filter('view');
  const view = chosenView === 'tree' || chosenView === 'list' ? chosenView : 'kanban';
  const query = filter('q');
  const assigneeFilter = filter('assignee');
  const complexity = filter('complexity');
  const priority = filter('priority');
  const riskFilter = filter('risk');
  const directionFilter = filter('direction');
  const grouped = filter('group') === '1';
  const activeOnly = filter('active') === '1';
  const blockedOnly = filter('blocked') === '1';
  const hideDone = filter('hideDone') === '1';
  const selected = searchParams.get('task');
  const stageParam = filter('stage');
  const stageFilter = TASK_STATES.find((state) => state === stageParam) ?? null;
  const { data: structure, error: structureError, reload: reloadStructure } = useTaskStructure(projectId);
  const directionNames = useMemo(() => new Map([
    [NO_DIRECTION, t('structure.none')],
    ...(structure?.directions ?? []).map(item => [item.id, `${item.code} — ${item.name}`] as const),
  ]), [structure, t]);
  const structureRows = useMemo(() => new Map(structure?.tasks.map(item => [item.id, item])), [structure]);

  function updateFilters(changes: Record<string, string>) {
    const next = new URLSearchParams(searchParams);
    const saved = { ...readPreference<Record<string, string>>(key, {}) };
    for (const [option, value] of Object.entries(changes)) {
      next.set(option, value);
      saved[option] = value;
    }
    savePreference(key, saved);
    setSearchParams(next, { replace: true });
  }

  const [project, setProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [participants, setParticipants] = useState<Map<string, string> | null>(
    null,
  );
  const [participantsNote, setParticipantsNote] = useState(false);

  const [directionEditor, setDirectionEditor] = useState<Direction | 'new' | null>(null);
  const groupingKey = `${key}.closed-groups`;
  const [closedGroups, setClosedGroups] = useState<string[]>(() => readPreference(groupingKey, []));
  const [createFor, setCreateFor] = useState<TaskState | null>(null);
  const [createDirection, setCreateDirection] = useState<string | null>(null);
  const [createNotice, setCreateNotice] = useState<string | null>(null);

  const [pendingMoveId, setPendingMoveId] = useState<string | null>(null);
  const [moveAlert, setMoveAlert] = useState<string | null>(null);

  // Явный выбор исполнителя для перехода в работу (CR-13): задача без
  // исполнителя не берётся молча от имени текущего пользователя.
  const [startPick, setStartPick] = useState<{
    task: Task;
    assignee: string;
  } | null>(null);

  // Защита от гонок при смене проекта (CR-03): ответ более раннего запроса
  // не должен подменять данные актуального проекта.
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scopeOf = useCallback(
    (pid: string | null | undefined) => `project:${pid ?? ''}`,
    [],
  );

  // Смена scope: ID-зависимые данные, ошибки и формы сбрасываются сразу.
  useEffect(() => {
    setProject(null);
    setTasks(null);
    setLoadError(null);
    setMembers(null);
    setParticipants(null);
    setParticipantsNote(false);
    setCreateFor(null);
    setCreateNotice(null);
    setPendingMoveId(null);
    setMoveAlert(null);
    setStartPick(null);
  }, [projectId]);

  const reloadTasks = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const scope = scopeOf(projectId);
    const attempt = enter(scope, 'load');
    const list = await client.listTasks(projectId);
    if (!isLive(scope, attempt, 'load')) {
      return;
    }
    setTasks(list);
  }, [client, projectId, enter, isLive, scopeOf]);

  const load = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const scope = scopeOf(projectId);
    const attempt = enter(scope, 'load');
    setLoadError(null);
    try {
      const [loadedProject, loadedTasks] = await Promise.all([
        client.getProject(projectId),
        client.listTasks(projectId),
      ]);
      if (!isLive(scope, attempt, 'load')) {
        return;
      }
      setProject(loadedProject);
      setTasks(loadedTasks);
    } catch (err) {
      if (!isLive(scope, attempt, 'load')) {
        return;
      }
      setTasks([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [client, projectId, enter, isLive, scopeOf, t]);

  const loadMembers = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const scope = scopeOf(projectId);
    const attempt = enter(scope, 'members');
    try {
      const loadedMembers = await client.listProjectMembers(projectId);
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setMembers(loadedMembers);
    } catch {
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setMembers(null);
      setParticipantsNote(true);
      return;
    }
    try {
      const list = await client.listParticipants();
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setParticipants(new Map(list.map((p) => [p.id, p.display_name])));
      setParticipantsNote(false);
    } catch {
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setParticipants(null);
      setParticipantsNote(true);
    }
  }, [client, projectId, enter, isLive, scopeOf]);

  useEffect(() => {
    void load();
    void loadMembers();
  }, [load, loadMembers]);

  useEventReload(
    () => {
      void reloadTasks().catch((err: unknown) => {
        setLoadError(describeApiError(err, t).message);
      });
    },
    (event) => event.project_id === projectId && event.type.startsWith('task.'),
  );

  const nameFor = useCallback(
    (participantId: string | null) => {
      if (!participantId) {
        return '—';
      }
      const name = participants?.get(participantId);
      return name ?? shortId(participantId);
    },
    [participants],
  );

  const visibleTasks = useMemo(() => {
    const list = tasks ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((task) => {
      if (task.archived || (stageFilter && task.state !== stageFilter)) return false;
      const direction = task.direction_id ?? NO_DIRECTION;
      if (directionFilter && direction !== directionFilter) return false;
      if (activeOnly && !structure?.directions.some(item => item.id === direction && item.state === 'active')) return false;
      if (blockedOnly && !structureRows.get(task.id)?.blocked) return false;
      if (hideDone && task.state === 'done') return false;
      if (complexity && String(task.complexity ?? 1) !== complexity) return false;
      if (priority && (task.priority ?? 'normal') !== priority) return false;
      if (assigneeFilter && task.assignee_participant_id !== assigneeFilter && !Object.values(task.team ?? {}).includes(assigneeFilter)) {
        return false;
      }
      if (riskFilter && task.risk !== riskFilter) {
        return false;
      }
      if (needle) {
        const haystack =
          `${task.title} ${task.number} #${task.number} ${task.id}`.toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
      }
      return true;
    });
  }, [tasks, stageFilter, assigneeFilter, riskFilter, query, complexity, priority,
    structure, structureRows, directionFilter, activeOnly, blockedOnly, hideDone]);

  const assigneeOptions = useMemo(() => {
    const ids = new Set(
      (members ?? []).map((member) => member.participant_id),
    );
    for (const task of tasks ?? []) {
      for (const id of Object.values(task.team ?? {})) if (id) ids.add(id);
    }
    return Array.from(ids);
  }, [members, tasks]);

  async function executeMove(task: Task, rule: { target: TaskState; command: TaskCommand }, assignee?: string | null) {
    const scope = scopeOf(projectId);
    if (!scopeMatches(scope)) {
      return;
    }
    setPendingMoveId(task.id);
    setMoveAlert(null);
    try {
      await client.runTaskCommand(task.id, {
        command: rule.command,
        expected_version: task.version,
        ...(rule.command === 'start'
          ? { assignee_participant_id: assignee ?? task.team?.coder ?? task.assignee_participant_id ?? null }
          : {}),
      });
      if (!scopeMatches(scope)) {
        return;
      }
      await reloadTasks();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setMoveAlert(
        `${t('board.moveFailed')} ${describeApiError(err, t).message}`,
      );
    } finally {
      if (scopeMatches(scope)) {
        setPendingMoveId(null);
      }
    }
  }

  async function requestMove(task: Task, target: TaskState) {
    const scope = scopeOf(projectId);
    if (!scopeMatches(scope)) {
      return;
    }
    const rule = moveRuleFor(task.state, target);
    if (!rule) {
      setMoveAlert(
        t('board.moveNotAllowed')
          .replace('{from}', t(LANE_LABEL[task.state]))
          .replace('{to}', t(LANE_LABEL[target])),
      );
      return;
    }
    // Явный выбор исполнителя (CR-13): переход незанятой задачи в работу
    // спрашивает, кто её берёт, вместо молчаливой подстановки текущего
    // пользователя. Задача с исполнителем сохраняет его.
    if (rule.command === 'start' && !task.team && !task.assignee_participant_id) {
      setStartPick({ task, assignee: '' });
      return;
    }
    await executeMove(task, rule);
  }

  async function confirmStart() {
    if (!startPick) {
      return;
    }
    const rule = moveRuleFor(startPick.task.state, 'in_progress');
    if (!rule) {
      setStartPick(null);
      return;
    }
    const pick = startPick;
    setStartPick(null);
    await executeMove(pick.task, rule, pick.assignee);
  }

  function openCreate(state: TaskState, direction = directionFilter) {
    setCreateNotice(null);
    setCreateDirection(direction && direction !== NO_DIRECTION ? direction : null);
    setCreateFor(state);
  }

  // Создание выполняется в scope доски (CR-03): диалог только собирает поля.
  async function handleCreate(payload: TaskCreatePayload): Promise<TaskCreateOutcome> {
    const scope = scopeOf(projectId);
    if (!projectId || !scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    const created = await client.createTask(projectId, {
      ...payload, ...(createDirection ? { direction_id: createDirection } : {}),
      ...(project?.role === 'owner' ? { spec_workflow: true } : {}),
    });
    if (!scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    let planned = false;
    let planError: string | null = null;
    if (createFor === 'planned') {
      try {
        await client.runTaskCommand(created.id, {
          command: 'plan',
          expected_version: created.version,
        });
        if (!scopeMatches(scope)) {
          throw new ApiError(409, 'stale_version', 'project scope changed');
        }
        planned = true;
      } catch (err) {
        if (!scopeMatches(scope)) {
          throw err;
        }
        // Задача остаётся в «Идее»: честное сообщение без ложного успеха.
        planError = describeApiError(err, t).message;
      }
    }
    return { task: created, planned, planError };
  }

  function handleCreated(outcome: TaskCreateOutcome) {
    void reloadStructure();
    if (createFor === 'planned' && !outcome.planned) {
      setCreateNotice(
        `${t('board.createdInIdeaPlanFail')}${outcome.planError ? ` ${outcome.planError}` : ''}`,
      );
    }
    void reloadTasks().catch((err: unknown) => {
      setLoadError(describeApiError(err, t).message);
    });
  }

  function clearStageFilter() {
    updateFilters({ stage: '' });
  }

  const boardProps: Omit<BoardViewProps, 'tasks' | 'view'> = {
    nameFor, pendingMoveId, directionNames: structure ? directionNames : undefined,
    onRequestMove: (task, target) => void requestMove(task, target),
    onLaneCreate: openCreate,
  };

  return (
    <div className="stack board-page">
      <div className="row-head">
        <div>
          <h1>{t('board.heading')}</h1>
          {project ? (
            <p className="muted">
              {project.name} · {project.slug} · {t('board.version')}{' '}
              {project.version}
            </p>
          ) : null}
        </div>
        <div className="row wrap">
        {project && !project.archived && project.role !== 'viewer' && <Button
          onClick={() => setDirectionEditor('new')}>{t('structure.newDirection')}</Button>}
        <Button variant="primary" onClick={() => openCreate('idea')}>
          {t('board.createTask')}
        </Button>
        </div>
      </div>

      <ErrorBanner message={loadError} />
      {moveAlert ? (
        <div className="error-banner" role="alert">
          {moveAlert}
        </div>
      ) : null}
      {createNotice ? (
        <div className="notice" role="status">
          {createNotice}
        </div>
      ) : null}

      {projectId ? <ProposalsSection projectId={projectId} /> : null}

      <div className="row wrap board-toolbar">
        <SearchInput
          value={query}
          onChange={value => updateFilters({ q: value })}
          placeholder={t('board.search')}
          ariaLabel={t('board.search')}
          clearLabel={t('common.close')}
        />
        <label className="field">{t('staff.status')}
          <select value={stageFilter ?? ''} onChange={e => updateFilters({ stage: e.target.value })}>
            <option value="">{t('staff.allStatuses')}</option>
            {TASK_STATES.map(state => <option key={state} value={state}>{t(STATE_LABEL[state])}</option>)}
          </select>
        </label>
        <label className="field">{t('staff.complexity')}
          <select value={complexity} onChange={e => updateFilters({ complexity: e.target.value })}>
            <option value="">{t('staff.anyComplexity')}</option>
            {[1,2,3].map(n => <option key={n}>{n}</option>)}
          </select>
        </label>
        <label className="field">{t('staff.priority')}
          <select value={priority} onChange={e => updateFilters({ priority: e.target.value })}>
            <option value="">{t('staff.anyPriority')}</option>
            {Object.entries(priorities).map(([id,label]) => <option key={id} value={id}>{t(label)}</option>)}
          </select>
        </label>
        <label className="field">
          <span>{t('board.filterAssignee')}</span>
          <select
            value={assigneeFilter}
            onChange={event => updateFilters({ assignee: event.target.value })}
            aria-label={t('board.filterAssignee')}
          >
            <option value="">{t('board.filterAll')}</option>
            {assigneeOptions.map((id) => (
              <option key={id} value={id}>
                {nameFor(id)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('board.filterRisk')}</span>
          <select
            value={riskFilter}
            onChange={event => updateFilters({ risk: event.target.value })}
            aria-label={t('board.filterRisk')}
          >
            <option value="">{t('board.filterAll')}</option>
            {RISKS.map((value) => (
              <option key={value} value={value}>
                {t(`risk.${value}` as TranslationKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">{t('structure.direction')}
          <select value={directionFilter} onChange={event => updateFilters({ direction: event.target.value })}>
            <option value="">{t('board.filterAll')}</option>
            {[...directionNames].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {([
          ['hideDone', hideDone, 'structure.hideDone'],
          ['active', activeOnly, 'structure.activeOnly'],
          ['blocked', blockedOnly, 'structure.blockedOnly'],
          ...(view === 'tree' ? [] : [['group', grouped, 'structure.group']]),
        ] as [string, boolean, TranslationKey][]).map(([id, checked, label]) =>
          <label key={id}><input type="checkbox" checked={checked}
            onChange={event => updateFilters({ [id]: event.target.checked ? '1' : '' })} /> {t(label)}</label>
        )}
        <Tabs
          tabs={[
            { id: 'kanban', label: t('board.viewKanban') },
            { id: 'list', label: t('board.viewList') },
            { id: 'tree', label: t('structure.tree') },
          ]}
          active={view}
          onChange={id => updateFilters({ view: id, task: '' })}
          ariaLabel={t('board.viewSwitch')}
        />
        <small>{t('staff.shown')} {visibleTasks.length} {t('staff.of')} {tasks?.length ?? 0}</small>
        {(stageFilter || priority || complexity || assigneeFilter || riskFilter || query ||
          directionFilter || hideDone || activeOnly || blockedOnly) &&
          <button className="button" onClick={() => updateFilters({
            priority: '', complexity: '', assignee: '', risk: '', q: '',
            stage: '', direction: '', hideDone: '', active: '', blocked: '', task: '',
          })}>{t('staff.reset')}</button>}
        {stageFilter ? (
          <button
            type="button"
            className="chip stage-chip"
            onClick={clearStageFilter}
            aria-label={`${t('board.stageFilter')}: ${t(LANE_LABEL[stageFilter])} — ${t('board.clearStageFilter')}`}
          >
            {t('board.stageFilter')}: {t(LANE_LABEL[stageFilter])}{' '}
            <span aria-hidden="true">×</span>
          </button>
        ) : null}
      </div>

      {members === null && participantsNote ? (
        <p className="hint">{t('pt.participantsNote')}</p>
      ) : null}

      {tasks === null ? (
        <LoadingState label={t('board.loading')} />
      ) : (
        <>
          {tasks.length === 0 && !loadError ? (
            <div className="notice">
              <strong>{t('board.projectEmpty')}</strong>{' '}
              {t('board.projectEmptyHint')}
            </div>
          ) : null}
          {view === 'tree' && projectId ? (
            structure ? <TaskTree projectId={projectId} data={structure} rootLabel={project?.name}
              visible={new Set(visibleTasks.map(task => task.id))} direction={directionFilter}
              activeOnly={activeOnly} selected={selected}
              reveal={!!(query || stageFilter || priority || complexity || assigneeFilter || riskFilter || blockedOnly)}
              onFocus={direction => updateFilters({ direction, task: '' })}
              onCreate={project?.role === 'viewer' || project?.archived ? undefined : direction => openCreate('idea', direction)}
              onEditDirection={project?.role === 'viewer' || project?.archived ? undefined : setDirectionEditor} />
              : structureError ? <ErrorBanner message={structureError} /> : <LoadingState label={t('common.loading')} />
          ) : grouped && structure && view !== 'tree' ? (
            [...directionNames].filter(([id]) => !directionFilter || id === directionFilter)
              .filter(([id]) => !activeOnly || structure.directions.some(item => item.id === id && item.state === 'active'))
              .map(([id, label]) => {
                const laneTasks = visibleTasks.filter(task => (task.direction_id ?? NO_DIRECTION) === id);
                const open = !closedGroups.includes(id);
                return <details className="panel board-direction" open={open} key={id}>
                  <summary onClick={event => {
                    event.preventDefault();
                    const next = open ? [...closedGroups, id] : closedGroups.filter(item => item !== id);
                    setClosedGroups(next);
                    savePreference(groupingKey, next);
                  }}>{label} · {laneTasks.length}</summary>
                  <BoardView {...boardProps} tasks={laneTasks} view={view}
                    onLaneCreate={structure.directions.some(item => item.id === id && item.state === 'archived')
                      ? undefined : state => openCreate(state, id)} />
                </details>;
              })
          ) : <BoardView {...boardProps} tasks={visibleTasks} view={view === 'tree' ? 'list' : view} />}
        </>
      )}

      {projectId && directionEditor && <DirectionDialog projectId={projectId}
        direction={directionEditor === 'new' ? undefined : directionEditor}
        onClose={() => setDirectionEditor(null)} onSaved={() => void reloadStructure()} />}
      <TaskCreateDialog members={members ?? []} nameFor={nameFor}
        open={createFor !== null}
        target={createFor === 'planned' ? 'planned' : 'idea'}
        onClose={() => setCreateFor(null)}
        onCreate={handleCreate}
        onCreated={handleCreated}
      />

      {/* Явный выбор исполнителя перед переводом в работу (CR-13). */}
      <Dialog
        open={startPick !== null}
        onClose={() => setStartPick(null)}
        title={t('board.assigneeDialogTitle')}
      >
        {startPick ? (
          <div className="stack">
            <p className="muted">
              {t('board.assigneeDialogText').replace(
                '{task}',
                `#${startPick.task.number} ${startPick.task.title}`,
              )}
            </p>
            {members === null ? (
              <p className="notice" role="alert">
                {t('board.assigneeUnavailable')}
              </p>
            ) : (
              <FormField
                label={t('board.filterAssignee')}
                htmlFor="board-start-assignee"
              >
                <select
                  id="board-start-assignee"
                  value={startPick.assignee}
                  onChange={(event) =>
                    setStartPick({ ...startPick, assignee: event.target.value })
                  }
                >
                  <option value="">{t('board.assigneeNone')}</option>
                  {assigneeOptions.filter(id => members.some(m => m.participant_id === id && !m.archived && m.role !== 'viewer')).map((id) => (
                    <option key={id} value={id}>
                      {nameFor(id)}
                    </option>
                  ))}
                </select>
              </FormField>
            )}
            <div className="form-actions">
              <Button
                variant="primary"
                disabled={members === null || !startPick.assignee}
                onClick={() => void confirmStart()}
              >
                {t('command.start')}
              </Button>
              <Button onClick={() => setStartPick(null)}>
                {t('board.cancel')}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      {/* При вызове доски без проектного URL (панель задачи) показываем
          ссылку на обзор проекта. */}
      {showProject && project ? (
        <p className="hint">
          {t('common.project')}:{' '}
          <Link className="link" to={`/projects/${project.id}/overview`}>
            {project.name}
          </Link>
        </p>
      ) : null}
    </div>
  );
}
