import { useCallback, useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { Task } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useProjects } from '../app/ProjectsProvider';
import { useContextPanel } from '../app/context/ContextPanelProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  FAV_PROJECTS_KEY,
  PROJECT_RECENCY_KEY,
  readStringArray,
} from '../app/storage';
import { useAsyncData } from '../app/useAsyncData';
import { useEventReload } from '../app/useEventReload';
import {
  loadProjectTaskCounts,
  loadProjectTasks,
  sumByState,
  type ProjectTasksGroup,
} from '../app/projectData';
import {
  Avatar,
  Button,
  EmptyState,
  LoadingState,
  Metric,
  Panel,
} from '../shared/ui';
import { DASHA_PORTRAIT } from '../shared/ui/portraits';

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

export function GlobalOverview() {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const { projects, error: projectsError, reload: reloadProjects } = useProjects();
  const { openChat } = useContextPanel();

  const displayName = session?.participant.display_name ?? '';
  const participantId = session?.participant.id ?? null;

  const colleagues = useAsyncData(() => client.listColleagues(), [client]);
  const tasks = useAsyncData(
    () => loadProjectTasks(client, projects),
    [client, projects],
  );

  useEventReload(() => reloadProjects(), (event) => event.type.startsWith('project.'));
  useEventReload(
    () => tasks.reload(),
    (event) => event.type.startsWith('task.'),
  );

  const [favIds, recentIds] = useMemo(() => {
    return [readStringArray(FAV_PROJECTS_KEY), readStringArray(PROJECT_RECENCY_KEY)];
    // localStorage content only changes through interactions that navigate;
    // reading per mount keeps the overview stable while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeProjects = useMemo(
    () => projects.filter((project) => !project.archived),
    [projects],
  );

  const groups: ProjectTasksGroup[] = tasks.data?.groups ?? [];
  const failedCount = tasks.data?.failedCount ?? 0;
  const inProgress = sumByState(groups, 'in_progress');
  const awaiting = sumByState(groups, 'in_review');

  const attention = useMemo(() => {
    const mine = groups.flatMap((group) =>
      group.tasks.filter(
        (task) =>
          !task.archived &&
          task.state !== 'done' &&
          task.assignee_participant_id === participantId,
      ),
    );
    const review = groups.flatMap((group) =>
      group.tasks.filter(
        (task) => !task.archived && task.state === 'in_review',
      ),
    );
    const seen = new Set<string>();
    return [...mine, ...review]
      .filter((task) => (seen.has(task.id) ? false : (seen.add(task.id), true)))
      .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
      .slice(0, 7);
  }, [groups, participantId]);

  const taskCounts = useAsyncData(
    () => loadProjectTaskCounts(client, activeProjects),
    [client, activeProjects],
  );

  const cards = useMemo(() => {
    const byId = new Map(activeProjects.map((project) => [project.id, project]));
    const pinned = favIds
      .map((id) => byId.get(id))
      .filter((project): project is NonNullable<typeof project> => Boolean(project));
    const recent = recentIds
      .map((id) => byId.get(id))
      .filter((project): project is NonNullable<typeof project> => Boolean(project))
      .filter((project) => !favIds.includes(project.id));
    return [...pinned, ...recent].slice(0, 6);
  }, [activeProjects, favIds, recentIds]);

  const countFor = useCallback(
    (projectId: string) =>
      taskCounts.data?.find((entry) => entry.project.id === projectId)?.count,
    [taskCounts.data],
  );

  const colleaguesValue = colleagues.loading
    ? '…'
    : colleagues.error
      ? '—'
      : String(colleagues.data?.length ?? 0);

  const metricsPartial = projectsError !== null || failedCount > 0;

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>
            {t('go.greeting')}, {displayName}
          </h1>
        </div>
      </div>

      <Panel>
        <div className="row">
          <Avatar name={t('shell.dasha')} portrait={DASHA_PORTRAIT} />
          <p className="grow muted" style={{ margin: 0 }}>
            {t('go.dashaSummary')}
          </p>
          <Button variant="primary" onClick={() => openChat()}>
            {t('go.openChat')}
          </Button>
        </div>
      </Panel>

      <div className="metrics">
        <Metric label={t('go.metricActiveProjects')} value={activeProjects.length} />
        <div className="panel metric">
          <small>{t('go.metricColleagues')}</small>
          <strong>{colleaguesValue}</strong>
          {colleagues.error ? (
            <small className="muted">{t('go.colleaguesError')}</small>
          ) : null}
        </div>
        <Metric label={t('go.metricTasksInProgress')} value={tasks.loading ? '…' : inProgress} />
        <Metric label={t('go.metricAwaiting')} value={tasks.loading ? '…' : awaiting} />
      </div>
      {metricsPartial ? (
        <p className="muted" role="status">
          {t('go.metricsPartial')}
        </p>
      ) : null}

      <div className="split">
        <Panel title={t('go.attentionTitle')}>
          {attention.length > 0 ? (
            <ul className="event-list">
              {attention.map((task) => (
                <li className="event-item" key={task.id}>
                  <div className="event-head">
                    <Link className="link" to={`/tasks/${task.id}`}>
                      #{task.number} {task.title}
                    </Link>
                    <span className="chip">{t(STATE_LABEL[task.state])}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : tasks.loading ? (
            <LoadingState label={t('common.loading')} />
          ) : (
            <EmptyState description={t('go.attentionEmpty')} />
          )}
          <p className="hint">{t('go.attentionNote')}</p>
        </Panel>
        <div>
          <h2>{t('go.pulseTitle')}</h2>
          <Panel>
            <EmptyState description={t('go.pulseNotConnected')} />
          </Panel>
        </div>
      </div>

      <div className="row-head">
        <h2>{t('go.projectsTitle')}</h2>
        <Link className="link" to="/projects">
          {t('go.allProjects')}
        </Link>
      </div>
      {cards.length === 0 ? (
        <EmptyState description={t('go.projectsEmpty')} />
      ) : (
        <ul className="project-grid">
          {cards.map((project) => {
            const count = countFor(project.id);
            return (
              <li className="project-card" key={project.id}>
                <div className="project-card-head">
                  <Avatar name={project.name} />
                  <h3>
                    <Link className="link" to={`/projects/${project.id}/overview`}>
                      {project.name}
                    </Link>
                  </h3>
                </div>
                {project.description ? (
                  <p className="muted project-description">{project.description}</p>
                ) : null}
                <div className="chips">
                  <span className="chip">
                    {project.archived
                      ? t('project.status.archived')
                      : t('project.status.active')}
                  </span>
                  <span className="chip">
                    {t('projects.tasks')}:{' '}
                    {taskCounts.loading ? '…' : count === null || count === undefined ? '—' : count}
                  </span>
                  <span className="chip">
                    {t('projects.role')}: {project.role ?? '—'}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {taskCounts.error ? (
        <p className="muted" role="status">
          {t('go.metricsPartial')}
        </p>
      ) : null}

      <div className="row-head">
        <h2>{t('go.recentTitle')}</h2>
      </div>
      <EmptyState description={t('go.recentNotConnected')} />
    </div>
  );
}
