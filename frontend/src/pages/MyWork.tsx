import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { RiskLevel, Task } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { loadProjectTasks, type ProjectTasksGroup } from '../app/projectData';
import { formatDate } from '../app/dates';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  SearchInput,
  Tabs,
} from '../shared/ui';

const TAB_KEY = 'apptrek.myWorkTab';

const TABS = [
  { id: 'all', labelKey: 'myWork.tabAll', connected: true },
  { id: 'mine', labelKey: 'myWork.tabMine', connected: true },
  { id: 'approval', labelKey: 'myWork.tabApproval', connected: false },
  // Ревьюера по задаче серверный API не отдаёт (Review не имеет списка по
  // ревьюеру): вкладка честно недоступна, а не показывает чужие задачи.
  { id: 'review', labelKey: 'myWork.tabReview', connected: false },
  { id: 'questions', labelKey: 'myWork.tabQuestions', connected: false },
  { id: 'watched', labelKey: 'myWork.tabWatched', connected: false },
  { id: 'done', labelKey: 'myWork.tabDone', connected: true },
] as const;

type TabId = (typeof TABS)[number]['id'];

const RISKS: RiskLevel[] = ['low', 'medium', 'high', 'critical'];

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

const EMPTY_BY_TAB: Partial<Record<TabId, TranslationKey>> = {
  all: 'myWork.emptyAll',
  mine: 'myWork.emptyMine',
  done: 'myWork.emptyDone',
};

function readStoredTab(): TabId {
  try {
    const raw = localStorage.getItem(TAB_KEY);
    if (raw && TABS.some((tab) => tab.id === raw)) {
      return raw as TabId;
    }
  } catch {
    // localStorage may be unavailable; the default tab is used.
  }
  return 'all';
}

/**
 * Личный центр действий (CR-04): во вкладки попадают только задачи самого
 * пользователя — назначенные ему или созданные им. Чужие задачи не показываются.
 */
function matchesTab(task: Task, tab: TabId, participantId: string | null): boolean {
  if (participantId === null) {
    return false;
  }
  if (task.archived) {
    return false;
  }
  const mine = task.assignee_participant_id === participantId;
  const authoredByMe = task.created_by === participantId;
  switch (tab) {
    case 'all':
      // Объединение моих незакрытых дел: назначенные мне и созданные мной.
      return task.state !== 'done' && (mine || authoredByMe);
    case 'mine':
      return mine && task.state !== 'done';
    case 'done':
      return task.state === 'done' && (mine || authoredByMe);
    default:
      // approval / review / questions / watched: контракта нет — не имитируем.
      return false;
  }
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

export function MyWork() {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const participantId = session?.participant.id ?? null;

  const [tab, setTab] = useState<TabId>(readStoredTab);
  const [groups, setGroups] = useState<ProjectTasksGroup[]>([]);
  const [failedCount, setFailedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Map<string, string> | null>(
    null,
  );
  const [participantsNote, setParticipantsNote] = useState(false);

  const [projectFilter, setProjectFilter] = useState('');
  const [riskFilter, setRiskFilter] = useState('');
  const [query, setQuery] = useState('');

  const setTabPersisted = useCallback((next: TabId) => {
    setTab(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      // Persisting is best-effort.
    }
  }, []);

  // Защита от гонок параллельных перезагрузок (CR-03): устаревший ответ
  // перезагрузки не подменяет свежие данные.
  const { enter, isLive } = useScopeGuard();

  const load = useCallback(async () => {
    const attempt = enter('my-work');
    setLoadError(null);
    try {
      const projects = await client.listProjects();
      const result = await loadProjectTasks(client, projects);
      if (!isLive('my-work', attempt)) {
        return;
      }
      setGroups(result.groups);
      setFailedCount(result.failedCount);
    } catch (err) {
      if (!isLive('my-work', attempt)) {
        return;
      }
      setGroups([]);
      setFailedCount(0);
      setLoadError(describeApiError(err, t).message);
    } finally {
      if (isLive('my-work', attempt)) {
        setLoading(false);
      }
    }
  }, [client, t, enter, isLive]);

  const loadParticipants = useCallback(async () => {
    try {
      const list = await client.listParticipants();
      setParticipants(new Map(list.map((p) => [p.id, p.display_name])));
      setParticipantsNote(false);
    } catch {
      setParticipants(null);
      // The catalogue may be denied by rights; names fall back to short IDs.
      setParticipantsNote(true);
    }
  }, [client]);

  useEffect(() => {
    void load();
    void loadParticipants();
  }, [load, loadParticipants]);

  useEventReload(() => void load(), (event) => event.type.startsWith('task.'));

  const counts = useMemo(() => {
    const map = new Map<TabId, number | null>();
    TABS.forEach((entry) => {
      if (!entry.connected) {
        map.set(entry.id, null);
        return;
      }
      map.set(
        entry.id,
        groups.reduce(
          (total, group) =>
            total +
            group.tasks.filter((task) =>
              matchesTab(task, entry.id, participantId),
            ).length,
          0,
        ),
      );
    });
    return map;
  }, [groups, participantId]);

  const visible = useMemo(() => {
    const items = groups.flatMap((group) =>
      group.tasks
        .filter((task) => matchesTab(task, tab, participantId))
        .map((task) => ({ task, project: group.project })),
    );
    const filtered = items.filter(({ task, project }) => {
      if (projectFilter && project.id !== projectFilter) {
        return false;
      }
      if (riskFilter && task.risk !== riskFilter) {
        return false;
      }
      if (query.trim()) {
        const needle = query.trim().toLowerCase();
        const haystack =
          `${task.title} ${task.number} #${task.number} ${task.id}`.toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
      }
      return true;
    });
    return filtered.sort((a, b) =>
      (b.task.updated_at ?? '').localeCompare(a.task.updated_at ?? ''),
    );
  }, [groups, tab, participantId, projectFilter, riskFilter, query]);

  const projectsWithTasks = useMemo(() => {
    const ids = new Set(groups.map((group) => group.project.id));
    return groups
      .map((group) => group.project)
      .filter(
        (project, index, list) =>
          ids.has(project.id) && list.findIndex((p) => p.id === project.id) === index,
      );
  }, [groups]);

  const nameFor = useCallback(
    (id: string | null) => {
      if (!id) {
        return '—';
      }
      const name = participants?.get(id);
      return name ?? shortId(id);
    },
    [participants],
  );

  const activeTab = TABS.find((entry) => entry.id === tab)!;

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('myWork.title')}</h1>
          <p className="muted">{t('myWork.subtitle')}</p>
        </div>
      </div>

      <Tabs
        tabs={TABS.map((entry) => {
          const count = counts.get(entry.id);
          return {
            id: entry.id,
            label: `${t(entry.labelKey)} (${
              count === null ? '—' : count
            })`,
          };
        })}
        active={tab}
        onChange={(id) => setTabPersisted(id as TabId)}
        ariaLabel={t('myWork.title')}
      />

      <div className="row wrap">
        <label className="field">
          <span>{t('myWork.filterProject')}</span>
          <select
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
          >
            <option value="">{t('myWork.filterAll')}</option>
            {projectsWithTasks.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('myWork.filterRisk')}</span>
          <select
            value={riskFilter}
            onChange={(event) => setRiskFilter(event.target.value)}
          >
            <option value="">{t('myWork.filterAll')}</option>
            {RISKS.map((risk) => (
              <option key={risk} value={risk}>
                {t(`risk.${risk}` as TranslationKey)}
              </option>
            ))}
          </select>
        </label>
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('myWork.search')}
          ariaLabel={t('myWork.search')}
          clearLabel={t('common.close')}
        />
      </div>

      {loadError ? <ErrorState description={loadError} /> : null}
      {failedCount > 0 ? (
        <p className="muted" role="status">
          {t('myWork.partial')}
        </p>
      ) : null}

      {!activeTab.connected ? (
        <EmptyState description={t('myWork.tabNotConnected')} />
      ) : !loadError && loading ? (
        <LoadingState label={t('common.loading')} />
      ) : !loadError && visible.length === 0 ? (
        <EmptyState
          description={
            projectFilter || riskFilter || query
              ? t('myWork.emptyFiltered')
              : EMPTY_BY_TAB[tab]
                ? t(EMPTY_BY_TAB[tab]!)
                : t('myWork.emptyFiltered')
          }
        />
      ) : !loadError ? (
        <>
          <div className="table-wrap my-work-table" data-testid="my-work-list">
            <table aria-label={t('myWork.title')}>
              <thead>
                <tr>
                  <th scope="col">{t('myWork.colTask')}</th>
                  <th scope="col">{t('myWork.colProject')}</th>
                  <th scope="col">{t('myWork.colState')}</th>
                  <th scope="col">{t('myWork.colRisk')}</th>
                  <th scope="col">{t('myWork.colAssignee')}</th>
                  <th scope="col">{t('myWork.colAuthor')}</th>
                  <th scope="col">{t('myWork.colDeadline')}</th>
                  <th scope="col">{t('myWork.colUpdated')}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(({ task, project }) => (
                  <tr key={task.id}>
                    <td>
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                    </td>
                    <td>{project.name}</td>
                    <td>
                      <span className="chip">{t(STATE_LABEL[task.state])}</span>
                    </td>
                    <td>
                      <span className={`chip risk-${task.risk}`}>
                        {t(`risk.${task.risk}` as TranslationKey)}
                      </span>
                    </td>
                    <td>{nameFor(task.assignee_participant_id)}</td>
                    <td>{nameFor(task.created_by)}</td>
                    <td>—</td>
                    <td>{formatDate(task.updated_at, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="event-list my-work-cards" data-testid="my-work-cards">
            {visible.map(({ task, project }) => (
              <li className="event-item" key={task.id}>
                <div className="event-head">
                  <Link className="link" to={`/tasks/${task.id}`}>
                    #{task.number} {task.title}
                  </Link>
                  <span className="muted">{project.name}</span>
                </div>
                <div className="event-meta muted">
                  <span className="chip">{t(STATE_LABEL[task.state])}</span>
                  <span className={`chip risk-${task.risk}`}>
                    {t(`risk.${task.risk}` as TranslationKey)}
                  </span>
                  <span>
                    {t('myWork.colAssignee')}: {nameFor(task.assignee_participant_id)}
                  </span>
                  <span>
                    {t('myWork.colAuthor')}: {nameFor(task.created_by)}
                  </span>
                  <span>{t('myWork.colDeadline')}: —</span>
                  <span>
                    {t('myWork.colUpdated')}: {formatDate(task.updated_at, lang)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {participants === null && participantsNote ? (
        <p className="hint">{t('pt.participantsNote')}</p>
      ) : null}
    </div>
  );
}
