import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import type { Idea, IdeaDetail, IdeaStatus, Project, Task } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { formatDate } from '../app/dates';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  SearchInput,
  Tabs,
  cx,
} from '../shared/ui';

export const IDEA_STATUS_LABEL: Record<IdeaStatus, TranslationKey> = {
  new: 'ideas.status.new',
  discussing: 'ideas.status.discussing',
  matured: 'ideas.status.matured',
  accepted: 'ideas.status.accepted',
  deferred: 'ideas.status.deferred',
  rejected: 'ideas.status.rejected',
};

const IDEA_TONE: Record<IdeaStatus, 'neutral' | 'accent' | 'success' | 'warn' | 'danger'> = {
  new: 'accent',
  discussing: 'accent',
  matured: 'warn',
  accepted: 'success',
  deferred: 'neutral',
  rejected: 'danger',
};

export const ideaCode = (number: number) => `IDEA-${String(number).padStart(3, '0')}`;

type IdeaView = 'all' | 'new' | 'discussing' | 'matured' | 'archive';

const ARCHIVE_STATUSES: readonly IdeaStatus[] = ['deferred', 'rejected'];

export function matchesIdeaView(idea: Idea, view: IdeaView): boolean {
  const archived = ARCHIVE_STATUSES.includes(idea.status);
  switch (view) {
    case 'new':
      return idea.status === 'new';
    case 'discussing':
      return idea.status === 'discussing' || idea.status === 'matured';
    case 'matured':
      return idea.status === 'matured';
    case 'archive':
      return archived;
    default:
      return true;
  }
}

export function projectIdeasUrl(projectId: string, ideaId?: string | null): string {
  const base = `/projects/${projectId}/ideas`;
  return ideaId ? `${base}?idea=${encodeURIComponent(ideaId)}` : base;
}

function NewIdeaDialog({
  projectId,
  onClose,
  onCreated,
}: {
  projectId: string;
  onClose: () => void;
  onCreated: (idea: Idea) => void;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const key = useRef<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return (
    <Dialog open onClose={onClose} title={t('ideas.newTitle')}>
      <form
        className="form stack"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || !title.trim()) return;
          setPending(true);
          setError('');
          try {
            key.current ??= globalThis.crypto?.randomUUID?.() ?? `idea-${Date.now()}-${Math.random()}`;
            const result = await client.createIdea(projectId, {
              title: title.trim(),
              description: description.trim() || null,
              category: category.trim() || null,
            }, key.current);
            if (!live.current) return;
            onCreated(result.idea);
            onClose();
          } catch (err) {
            if (live.current) setError(describeApiError(err, t).message);
          } finally {
            if (live.current) setPending(false);
          }
        }}
      >
        <label>
          {t('ideas.fieldTitle')}
          <input
            value={title}
            required
            maxLength={300}
            autoFocus
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label>
          {t('ideas.fieldDescription')}
          <textarea
            value={description}
            rows={5}
            maxLength={20000}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <label>
          {t('ideas.fieldCategory')}
          <input
            value={category}
            maxLength={64}
            onChange={(event) => setCategory(event.target.value)}
          />
        </label>
        <p className="hint">{t('ideas.notATask')}</p>
        {error ? <p role="alert">{error}</p> : null}
        <Button type="submit" variant="primary" disabled={pending || !title.trim()}>
          {t('ideas.create')}
        </Button>
      </form>
    </Dialog>
  );
}

function IdeaCard({
  ideaId,
  canWrite,
  canDecide,
  tasks,
  onBack,
  onChanged,
}: {
  ideaId: string;
  canWrite: boolean;
  canDecide: boolean;
  tasks: Task[];
  onBack: () => void;
  onChanged: () => void;
}) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const [detail, setDetail] = useState<IdeaDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [pending, setPending] = useState(false);
  const [decisionStatus, setDecisionStatus] = useState<Exclude<IdeaStatus, 'new'>>('matured');
  const [decisionNote, setDecisionNote] = useState('');
  const [linkTaskId, setLinkTaskId] = useState('');
  const [decisionError, setDecisionError] = useState('');
  const me = useAuth().session?.participant.id;
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState('');
  const { enter, isLive } = useScopeGuard();
  const scope = `idea:${ideaId}`;

  const load = useCallback(async () => {
    const attempt = enter(scope, 'load');
    setError(null);
    try {
      const loaded = await client.getIdea(ideaId);
      if (!isLive(scope, attempt, 'load')) return;
      setDetail(loaded);
      setDecisionStatus(
        loaded.idea.status === 'new' ? 'matured' : loaded.idea.status,
      );
      setDecisionNote(loaded.idea.decision_note ?? '');
      setLinkTaskId(loaded.idea.linked_task_id ?? '');
    } catch (err) {
      if (!isLive(scope, attempt, 'load')) return;
      setDetail(null);
      setError(describeApiError(err, t).message);
    } finally {
      if (isLive(scope, attempt, 'load')) setLoading(false);
    }
  }, [client, ideaId, t, enter, isLive, scope]);

  useEffect(() => {
    setDetail(null);
    setLoading(true);
    setError(null);
    void load();
  }, [load]);

  useEventReload(() => void load(), (event) => event.type.startsWith('idea.'));

  async function submitComment() {
    if (pending || !comment.trim()) return;
    setPending(true);
    setError(null);
    try {
      await client.addIdeaMessage(ideaId, { body: comment.trim() });
      setComment('');
      await load();
      onChanged();
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setPending(false);
    }
  }

  async function submitDecision() {
    if (!detail || pending) return;
    setPending(true);
    setDecisionError('');
    try {
      await client.decideIdea(ideaId, {
        expected_version: detail.idea.version,
        status: decisionStatus,
        note: decisionNote.trim() || null,
        linked_task_id: decisionStatus === 'accepted'
          ? (linkTaskId || null)
          : null,
      });
      await load();
      onChanged();
    } catch (err) {
      setDecisionError(
        err instanceof ApiError && err.reason_code === 'stale_version'
          ? t('ideas.staleDecision')
          : describeApiError(err, t).message,
      );
      await load();
    } finally {
      setPending(false);
    }
  }

  function startEdit() {
    if (!detail) return;
    setEditTitle(detail.idea.title);
    setEditDescription(detail.idea.description ?? '');
    setEditCategory(detail.idea.category ?? '');
    setEditError('');
    setEditing(true);
  }

  async function submitEdit() {
    if (!detail || editPending || !editTitle.trim()) return;
    setEditPending(true);
    setEditError('');
    try {
      await client.updateIdea(ideaId, {
        expected_version: detail.idea.version,
        title: editTitle.trim(),
        description: editDescription.trim() || null,
        category: editCategory.trim() || null,
      });
      setEditing(false);
      await load();
      onChanged();
    } catch (err) {
      // Конфликт версий: обновляем карточку и просим проверить правку повторно.
      if (err instanceof ApiError && err.reason_code === 'stale_version') {
        setEditError(t('ideas.editConflict'));
        await load();
        setEditing(true);
      } else {
        setEditError(describeApiError(err, t).message);
      }
    } finally {
      setEditPending(false);
    }
  }

  if (loading && !detail && !error) {
    return <LoadingState label={t('common.loading')} />;
  }
  if (!detail) {
    return (
      <div className="stack">
        <ErrorState
          description={error ?? t('common.error')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
        <div>
          <Button onClick={onBack}>{t('ideas.back')}</Button>
        </div>
      </div>
    );
  }
  const idea = detail.idea;
  // Полномочия правки: автор, владелец/администратор или руководитель проекта.
  const canEdit = canWrite && (idea.author_id === me || canDecide);
  const needsNote = decisionStatus === 'deferred' || decisionStatus === 'rejected';
  return (
    <div className="stack idea-card" data-testid="idea-card">
      <div className="row between wrap">
        <Button onClick={onBack}>{t('ideas.back')}</Button>
        <Badge tone={IDEA_TONE[idea.status]}>{t(IDEA_STATUS_LABEL[idea.status])}</Badge>
      </div>
      <Panel
        title={`${ideaCode(idea.number)} · ${idea.title}`}
        actions={
          canEdit && !editing && idea.status !== 'accepted' ? (
            <Button onClick={startEdit}>{t('ideas.edit')}</Button>
          ) : undefined
        }
      >
        {editing ? (
          <form
            className="stack"
            data-testid="idea-edit-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitEdit();
            }}
          >
            <label>
              {t('ideas.fieldTitle')}
              <input
                value={editTitle}
                required
                maxLength={300}
                onChange={(event) => setEditTitle(event.target.value)}
              />
            </label>
            <label>
              {t('ideas.fieldDescription')}
              <textarea
                rows={4}
                maxLength={20000}
                value={editDescription}
                onChange={(event) => setEditDescription(event.target.value)}
              />
            </label>
            <label>
              {t('ideas.fieldCategory')}
              <input
                value={editCategory}
                maxLength={64}
                onChange={(event) => setEditCategory(event.target.value)}
              />
            </label>
            {editError ? <p role="alert">{editError}</p> : null}
            <div className="row">
              <Button type="submit" variant="primary" disabled={editPending || !editTitle.trim()}>
                {t('ideas.saveEdit')}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setEditError('');
                }}
              >
                {t('ideas.cancelEdit')}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <p className="muted">
              {idea.author_name ?? idea.author_id.slice(0, 8)} · {formatDate(idea.created_at, lang)}
              {idea.category ? ` · ${idea.category}` : ''}
            </p>
            {idea.description ? (
              <p className="idea-description">{idea.description}</p>
            ) : null}
            {canEdit && idea.status === 'accepted' ? (
              <p className="hint" data-testid="idea-accepted-locked">
                {t('ideas.acceptedLocked')}
              </p>
            ) : null}
          </>
        )}
        {idea.decision_note ? (
          <p className="hint">
            {t('ideas.decisionNote')}: {idea.decision_note}
            {idea.decided_by_name ? ` — ${idea.decided_by_name}` : ''}
          </p>
        ) : null}
        {idea.linked_task_id ? (
          <p>
            <Link className="link" to={`/tasks/${idea.linked_task_id}`}>
              {t('ideas.linkedTask')}: {t('ideas.openTask')}
            </Link>
          </p>
        ) : null}
      </Panel>

      <Panel title={t('ideas.discussion')}>
        {detail.messages.length === 0 ? (
          <EmptyState description={t('ideas.noMessages')} />
        ) : (
          <ul className="event-list" data-testid="idea-messages">
            {detail.messages.map((item) => (
              <li className="event-item" key={item.id}>
                <div className="event-head">
                  <strong>{item.author_name ?? item.author_id.slice(0, 8)}</strong>
                  <small className="muted">{formatDate(item.created_at, lang)}</small>
                </div>
                <p>{item.body}</p>
              </li>
            ))}
          </ul>
        )}
        {canWrite ? (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void submitComment();
            }}
          >
            <label>
              {t('ideas.comment')}
              <textarea
                rows={3}
                maxLength={20000}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
              />
            </label>
            <div>
              <Button type="submit" variant="primary" disabled={pending || !comment.trim()}>
                {t('ideas.send')}
              </Button>
            </div>
          </form>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
      </Panel>

      {canDecide ? (
        <Panel title={t('ideas.decision')}>
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void submitDecision();
            }}
          >
            <label>
              {t('ideas.decisionStatus')}
              <select
                value={decisionStatus}
                onChange={(event) => setDecisionStatus(event.target.value as Exclude<IdeaStatus, 'new'>)}
              >
                {(['matured', 'accepted', 'deferred', 'rejected', 'discussing'] as const).map(
                  (status) => (
                    <option key={status} value={status}>
                      {t(IDEA_STATUS_LABEL[status])}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label>
              {t('ideas.decisionNoteField')}
              <textarea
                rows={3}
                maxLength={20000}
                value={decisionNote}
                required={needsNote}
                onChange={(event) => setDecisionNote(event.target.value)}
              />
            </label>
            {decisionStatus === 'accepted' ? (
              <label>
                {t('ideas.linkedTaskField')}
                <select
                  value={linkTaskId}
                  onChange={(event) => setLinkTaskId(event.target.value)}
                >
                  <option value="">{t('ideas.noLinkedTask')}</option>
                  {tasks
                    .filter((task) => !task.archived)
                    .map((task) => (
                      <option key={task.id} value={task.id}>
                        #{task.number} {task.title}
                      </option>
                    ))}
                </select>
              </label>
            ) : null}
            {decisionError ? <p role="alert">{decisionError}</p> : null}
            <div>
              <Button type="submit" variant="primary" disabled={pending}>
                {t('ideas.recordDecision')}
              </Button>
            </div>
          </form>
        </Panel>
      ) : null}

      <Panel title={t('ideas.history')}>
        {(detail.decisions ?? []).length === 0 ? (
          <EmptyState description={t('ideas.historyEmpty')} />
        ) : (
          <ul className="event-list" data-testid="idea-decisions">
            {(detail.decisions ?? []).map((item) => (
              <li className="event-item" key={item.id}>
                <div className="event-head">
                  <Badge tone={IDEA_TONE[item.status] ?? 'neutral'}>
                    {t(IDEA_STATUS_LABEL[item.status] ?? 'ideas.status.discussing')}
                  </Badge>
                  <small className="muted">
                    {item.decided_by_name ?? item.decided_by.slice(0, 8)} ·{' '}
                    {formatDate(item.decided_at, lang)}
                  </small>
                  {item.linked_task_id ? (
                    <Link className="link" to={`/tasks/${item.linked_task_id}`}>
                      {t('ideas.linkedTask')}
                    </Link>
                  ) : null}
                </div>
                {item.note ? <p>{item.note}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

export function ProjectIdeas() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t, lang } = useI18n();
  const client = useApiClient();
  const me = useAuth().session?.participant.id;
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedIdea = searchParams.get('idea');

  const [project, setProject] = useState<Project | null>(null);
  const [ideas, setIdeas] = useState<Idea[] | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<IdeaView>('all');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [formOpen, setFormOpen] = useState(false);

  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project-ideas:${id ?? ''}`;

  useEffect(() => {
    setProject(null);
    setIdeas(null);
    setTasks([]);
    setError(null);
    setLoading(true);
    setView('all');
    setQuery('');
    setCategory('');
    setFormOpen(false);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) return;
    const attempt = enter(scope, 'load');
    setLoading(true);
    setError(null);
    const settled = await Promise.allSettled([
      client.getProject(id),
      client.listIdeas(id),
      client.listTasks(id),
    ]);
    if (!isLive(scope, attempt, 'load')) return;
    const [projectRes, ideasRes, tasksRes] = settled;
    if (projectRes.status === 'fulfilled') {
      setProject(projectRes.value);
    } else {
      setProject(null);
      setError(describeApiError(projectRes.reason, t).message);
    }
    if (ideasRes.status === 'fulfilled') {
      setIdeas(ideasRes.value.ideas);
    } else {
      setIdeas(null);
      setError(describeApiError(ideasRes.reason, t).message);
    }
    setTasks(tasksRes.status === 'fulfilled' ? tasksRes.value : []);
    setLoading(false);
  }, [client, id, t, enter, isLive, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const reloadIdeas = useCallback(async () => {
    if (!id) return;
    const attempt = enter(scope, 'reload');
    try {
      const result = await client.listIdeas(id);
      if (isLive(scope, attempt, 'reload')) setIdeas(result.ideas);
    } catch (err) {
      if (isLive(scope, attempt, 'reload')) setError(describeApiError(err, t).message);
    }
  }, [client, id, t, enter, isLive, scope]);

  useEventReload(() => void reloadIdeas(),
    (event) => event.project_id === id && event.type.startsWith('idea.'));

  const canWrite = Boolean(project && !project.archived && project.role !== 'viewer');
  const canDecide = Boolean(
    project
    && !project.archived
    && (project.role === 'owner'
      || project.role === 'admin'
      || (project.management?.lead_id !== null
        && project.management?.lead_id === me)),
  );

  const categories = useMemo(
    () => Array.from(new Set((ideas ?? []).map((item) => item.category).filter(Boolean))) as string[],
    [ideas],
  );

  const counts = useMemo(() => {
    const list = ideas ?? [];
    return {
      total: list.length,
      discussing: list.filter((item) => matchesIdeaView(item, 'discussing')).length,
      matured: list.filter((item) => item.status === 'matured').length,
      deferred: list.filter((item) => item.status === 'deferred').length,
    };
  }, [ideas]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (ideas ?? []).filter((item) => {
      if (!matchesIdeaView(item, view)) return false;
      if (category && item.category !== category) return false;
      if (!needle) return true;
      return [
        ideaCode(item.number),
        item.title,
        item.description ?? '',
        item.category ?? '',
        item.author_name ?? '',
      ].join(' ').toLowerCase().includes(needle);
    });
  }, [ideas, view, query, category]);

  function openIdea(ideaId: string) {
    const next = new URLSearchParams(searchParams);
    next.set('idea', ideaId);
    setSearchParams(next);
  }

  function closeIdea() {
    const next = new URLSearchParams(searchParams);
    next.delete('idea');
    setSearchParams(next);
  }

  if (loading && !project && !ideas && !error) {
    return <LoadingState label={t('common.loading')} />;
  }
  if (!project && error) {
    return (
      <div className="stack" data-testid="project-ideas">
        <ErrorState
          description={error}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  return (
    <div className="stack ideas-page" data-testid="project-ideas" data-project-id={id}>
      {selectedIdea ? (
        <IdeaCard
          key={selectedIdea}
          ideaId={selectedIdea}
          canWrite={canWrite}
          canDecide={canDecide}
          tasks={tasks}
          onBack={closeIdea}
          onChanged={() => void reloadIdeas()}
        />
      ) : (
        <>
          <div className="row between wrap">
            <div>
              <h2>{t('ideas.title')}</h2>
              <p className="muted">{t('ideas.subtitle')}</p>
            </div>
            {canWrite ? (
              <Button variant="primary" onClick={() => setFormOpen(true)}>
                {t('ideas.new')}
              </Button>
            ) : null}
          </div>

          {formOpen && id && scopeMatches(scope) ? (
            <NewIdeaDialog
              projectId={id}
              onClose={() => setFormOpen(false)}
              onCreated={() => {
                void reloadIdeas();
              }}
            />
          ) : null}

          <div className="idea-metrics" data-testid="idea-metrics">
            <div className="metric">
              <small>{t('ideas.total')}</small>
              <strong>{counts.total}</strong>
            </div>
            <div className="metric">
              <small>{t('ideas.countDiscussing')}</small>
              <strong>{counts.discussing}</strong>
            </div>
            <div className="metric">
              <small>{t('ideas.countMatured')}</small>
              <strong>{counts.matured}</strong>
            </div>
            <div className="metric">
              <small>{t('ideas.countDeferred')}</small>
              <strong>{counts.deferred}</strong>
            </div>
          </div>

          <Tabs
            ariaLabel={t('ideas.viewsAria')}
            active={view}
            onChange={(next) => setView(next as IdeaView)}
            tabs={[
              { id: 'all', label: t('ideas.view.all') },
              { id: 'new', label: t('ideas.view.new') },
              { id: 'discussing', label: t('ideas.view.discussing') },
              { id: 'matured', label: t('ideas.view.matured') },
              { id: 'archive', label: t('ideas.view.archive') },
            ]}
          />

          <div className="row wrap ideas-toolbar">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder={t('ideas.search')}
              ariaLabel={t('ideas.search')}
              clearLabel={t('ideas.searchClear')}
            />
            {categories.length > 0 ? (
              <select
                aria-label={t('ideas.categoryFilter')}
                value={category}
                onChange={(event) => setCategory(event.target.value)}
              >
                <option value="">{t('ideas.allCategories')}</option>
                {categories.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            ) : null}
            <span className="muted">
              {t('ideas.count')}: {visible.length} / {(ideas ?? []).length}
            </span>
          </div>

          {error ? <ErrorState description={error} /> : null}
          {ideas === null && !error ? <LoadingState label={t('common.loading')} /> : null}
          {ideas !== null && visible.length === 0 ? (
            <EmptyState
              description={(ideas ?? []).length === 0 ? t('ideas.empty') : t('ideas.emptyFiltered')}
            />
          ) : null}
          {visible.length > 0 ? (
            <section className="panel idea-list" data-testid="idea-list">
              {visible.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className="idea-row"
                  data-testid={`idea-row-${item.number}`}
                  onClick={() => openIdea(item.id)}
                >
                  <span className="idea-row-main">
                    <small className="muted">
                      {ideaCode(item.number)}
                      {item.category ? ` · ${item.category}` : ''}
                      {item.linked_task_id ? ` · ${t('ideas.hasTask')}` : ''}
                    </small>
                    <strong>{item.title}</strong>
                    <small className="muted">
                      {item.author_name ?? item.author_id.slice(0, 8)} ·{' '}
                      {formatDate(item.created_at, lang)}
                    </small>
                  </span>
                  <span className="idea-row-side">
                    <span
                      className={cx('idea-status')}
                      data-state={item.status}
                    >
                      {t(IDEA_STATUS_LABEL[item.status])}
                    </span>
                    <small className="muted" title={t('ideas.messages')}>
                      ▤ {item.messages_count ?? 0}
                    </small>
                  </span>
                </button>
              ))}
            </section>
          ) : null}
          <p className="hint">{t('ideas.notATask')}</p>
        </>
      )}
    </div>
  );
}
