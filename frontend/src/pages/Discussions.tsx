import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Discussion, Task } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { formatDateTime } from '../app/dates';
import { useEntityRefresh, notifyEntityRefresh } from '../app/entityRefresh';
import { nameFor, useParticipantNames } from '../app/participantNames';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Button,
  Dialog,
  EmptyState,
  FormField,
  LoadingState,
  SearchInput,
  Tabs,
  cx,
} from '../shared/ui';

type SectionTab = 'discussions' | 'votes';
type StateFilter = 'active' | 'archived' | 'all';

const STATE_FILTERS: Array<{ id: StateFilter; labelKey: TranslationKey }> = [
  { id: 'active', labelKey: 'discussions.filterActive' },
  { id: 'archived', labelKey: 'discussions.filterArchive' },
  { id: 'all', labelKey: 'discussions.filterAll' },
];

export function DiscussionsPage({
  projectIdOverride,
}: {
  projectIdOverride?: string;
} = {}) {
  const params = useParams<{ projectId: string }>();
  const projectId = projectIdOverride ?? params.projectId;
  const { t, lang } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();
  const names = useParticipantNames();

  const [discussions, setDiscussions] = useState<Discussion[] | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tab, setTab] = useState<SectionTab>('discussions');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('active');

  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createTaskId, setCreateTaskId] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Защита от гонок при смене проекта (CR-03).
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${projectId ?? ''}`;

  // Смена scope сбрасывает списки и форму создания.
  useEffect(() => {
    setDiscussions(null);
    setTasks(null);
    setLoadError(null);
    setCreateOpen(false);
    setCreateError(null);
  }, [projectId]);

  const reloadList = useCallback(async () => {
    if (!projectId) {
      setDiscussions([]);
      return;
    }
    const attempt = enter(scope, 'reload');
    try {
      const list = await client.listDiscussions(projectId);
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setDiscussions(list);
      setLoadError(null);
    } catch (err) {
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setDiscussions([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [client, projectId, t, enter, isLive, scope]);

  const load = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const attempt = enter(scope, 'load');
    setLoadError(null);
    const settled = await Promise.allSettled([
      client.listDiscussions(projectId),
      client.listTasks(projectId),
    ]);
    if (!isLive(scope, attempt, 'load')) {
      return;
    }
    if (settled[0].status === 'fulfilled') {
      setDiscussions(settled[0].value);
    } else {
      setDiscussions([]);
      setLoadError(describeApiError(settled[0].reason, t).message);
    }
    if (settled[1].status === 'fulfilled') {
      setTasks(settled[1].value);
    } else {
      // Без списка задач связь на карточках честно показывается коротким ID.
      setTasks(null);
    }
  }, [client, projectId, t, enter, isLive, scope]);

  useEffect(() => {
    setDiscussions(null);
    setTasks(null);
    void load();
  }, [load]);

  // Мгновенная перечитка списка после мутаций в карточке обсуждения.
  useEntityRefresh('discussions', projectId ?? null, () => void reloadList());

  // SSE по проекту перечитывает список; карточка обсуждения перечитывается
  // сама (см. DiscussionPanel).
  useEventReload(
    () => void reloadList(),
    (event) =>
      event.project_id === projectId &&
      (event.type.startsWith('message.') ||
        event.type.startsWith('proposal.') ||
        event.type === 'discussion.created'),
  );

  const visible = useMemo(() => {
    const list = discussions ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((item) => {
      if (stateFilter === 'active' && item.archived) {
        return false;
      }
      if (stateFilter === 'archived' && !item.archived) {
        return false;
      }
      if (needle && !item.title.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
  }, [discussions, query, stateFilter]);

  const taskLabel = useCallback(
    (taskId: string) => {
      const task = tasks?.find((item) => item.id === taskId);
      return task ? `#${task.number} ${task.title}` : taskId.slice(0, 8);
    },
    [tasks],
  );

  function openCreate() {
    setCreateOpen(true);
    setCreateTitle('');
    setCreateTaskId('');
    setCreateError(null);
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (!projectId || !createTitle.trim()) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await client.createDiscussion(projectId, {
        title: createTitle.trim(),
        task_id: createTaskId ? createTaskId : null,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setCreateOpen(false);
      setCreateTitle('');
      setCreateTaskId('');
      notifyEntityRefresh('discussions', projectId);
      await reloadList();
      // Связь с задачей реальная; карточка открывается в панели по URL.
      navigate(`/discussions/${created.id}`);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setCreateError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setCreating(false);
      }
    }
  }

  function openCard(discussion: Discussion) {
    navigate(`/discussions/${discussion.id}`);
  }

  function onCardKeyDown(event: ReactKeyboardEvent, discussion: Discussion) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openCard(discussion);
    }
  }

  const filtersActive = stateFilter !== 'active' || query.trim() !== '';

  return (
    <div className="stack discussions-page" data-testid="discussions-page">
      <div className="row-head">
        <div>
          <h1>{t('discussions.title')}</h1>
          <p className="muted">{t('discussions.subtitle')}</p>
        </div>
        {tab === 'discussions' ? (
          <Button variant="primary" onClick={openCreate}>
            {t('discussions.new')}
          </Button>
        ) : null}
      </div>

      <ErrorBanner message={loadError} />

      <Tabs
        tabs={[
          { id: 'discussions', label: t('discussions.tabDiscussions') },
          { id: 'votes', label: t('discussions.tabVotes') },
        ]}
        active={tab}
        onChange={(id) => setTab(id as SectionTab)}
        ariaLabel={t('discussions.title')}
      />

      {tab === 'votes' ? (
        <EmptyState
          title={t('entity.vote')}
          description={t('discussions.votesNotConnected')}
        />
      ) : (
        <>
          <div className="row wrap board-toolbar">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder={t('discussions.search')}
              ariaLabel={t('discussions.search')}
              clearLabel={t('common.close')}
            />
            <div
              className="chips"
              role="group"
              aria-label={t('discussions.stateFilter')}
            >
              {STATE_FILTERS.map((filter) => (
                <button
                  key={filter.id}
                  type="button"
                  className={cx(
                    'chip',
                    'chip-btn',
                    stateFilter === filter.id && 'chip-active',
                  )}
                  aria-pressed={stateFilter === filter.id}
                  onClick={() => setStateFilter(filter.id)}
                >
                  {t(filter.labelKey)}
                </button>
              ))}
            </div>
          </div>

          {discussions === null ? (
            <LoadingState label={t('discussions.loading')} />
          ) : visible.length === 0 ? (
            filtersActive ? (
              <EmptyState description={t('discussions.emptyFiltered')} />
            ) : (
              <EmptyState
                description={`${t('discussions.empty')} ${t('discussions.emptyHint')}`}
              />
            )
          ) : (
            <ul className="disc-list">
              {visible.map((item) => (
                <li key={item.id}>
                  <div
                    className="disc-card"
                    role="button"
                    tabIndex={0}
                    aria-label={item.title}
                    onClick={() => openCard(item)}
                    onKeyDown={(event) => onCardKeyDown(event, item)}
                  >
                    <div className="disc-card-head">
                      <h3>{item.title}</h3>
                      {item.archived ? (
                        <span className="chip">{t('discussions.archive')}</span>
                      ) : null}
                    </div>
                    <div className="disc-card-meta">
                      <span className="muted">
                        {t('common.author')}: {nameFor(names, item.created_by)}
                      </span>
                      <span className="muted">
                        {t('common.created')}:{' '}
                        {formatDateTime(item.created_at, lang)}
                      </span>
                    </div>
                    {item.task_id ? (
                      <div className="disc-card-task">
                        <span className="muted">{t('discussions.task')}:</span>{' '}
                        <Link
                          className="link"
                          to={`/tasks/${item.task_id}`}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {taskLabel(item.task_id)}
                        </Link>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} title={t('discussions.new')}>
        <form className="form" onSubmit={onCreate}>
          <ErrorBanner message={createError} />
          <FormField label={t('discussions.titleField')} htmlFor="disc-create-title">
            <input
              id="disc-create-title"
              value={createTitle}
              onChange={(event) => setCreateTitle(event.target.value)}
              maxLength={300}
              required
              autoFocus
            />
          </FormField>
          <FormField
            label={t('discussions.linkTask')}
            htmlFor="disc-create-task"
            hint={t('discussions.linkTaskHint')}
          >
            <select
              id="disc-create-task"
              value={createTaskId}
              onChange={(event) => setCreateTaskId(event.target.value)}
            >
              <option value="">{t('discussions.linkTaskNone')}</option>
              {(tasks ?? []).map((task) => (
                <option key={task.id} value={task.id}>
                  #{task.number} {task.title}
                </option>
              ))}
            </select>
          </FormField>
          <div className="form-actions">
            <Button
              type="submit"
              variant="primary"
              pending={creating}
              disabled={!createTitle.trim()}
            >
              {creating ? t('common.creating') : t('discussions.create')}
            </Button>
            <Button onClick={() => setCreateOpen(false)}>{t('common.cancel')}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
