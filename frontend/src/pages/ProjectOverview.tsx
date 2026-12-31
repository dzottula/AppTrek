import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ApiError, managementChat } from '../api/client';
import { ProjectActivity } from '../components/ProjectActivity';
import { useTaskStructure } from '../components/TaskTree';
import { describeApiError } from '../api/errors';
import {
  TASK_STATES,
  type Idea,
  type PlanState,
  type Project,
  type Task,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import {
  TaskCreateDialog,
  type TaskCreateOutcome,
  type TaskCreatePayload,
} from '../components/TaskCreateDialog';
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
} from '../shared/ui';

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

export function ProjectOverview() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();
  const { data: structure } = useTaskStructure(id);

  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);

  // Прогресс утверждённого плана читается существующим API управления;
  // отказ (нет прав или плана ещё нет) не ломает обзор.
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [planLoaded, setPlanLoaded] = useState(false);

  // PRJ-01.6: идеи, ожидающие рассмотрения, — событие для владельца.
  const [ideas, setIdeas] = useState<Idea[] | null>(null);

  const [formOpen, setFormOpen] = useState(false);

  // Защита от гонок при смене проекта (CR-03): поздний ответ по старому
  // проекту не подменяет данные актуального.
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${id ?? ''}`;

  // Смена scope сбрасывает ID-зависимые данные, ошибки и форму.
  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setTasks(null);
    setTasksError(null);
    setPlan(null);
    setPlanLoaded(false);
    setIdeas(null);
    setFormOpen(false);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'load');
    setLoading(true);
    setProjectError(null);
    setTasksError(null);
    setPlanLoaded(false);

    const settled = await Promise.allSettled([
      client.getProject(id),
      client.listTasks(id),
      managementChat.plans(id),
      client.listIdeas(id),
    ]);
    if (!isLive(scope, attempt, 'load')) {
      return;
    }

    const [projectRes, tasksRes, planRes, ideasRes] = settled;
    if (projectRes.status === 'fulfilled') {
      setProject(projectRes.value);
    } else {
      setProject(null);
      setProjectError(describeApiError(projectRes.reason, t).message);
    }
    if (tasksRes.status === 'fulfilled') {
      setTasks(tasksRes.value);
    } else {
      setTasks(null);
      setTasksError(describeApiError(tasksRes.reason, t).message);
    }
    setPlan(planRes.status === 'fulfilled' ? planRes.value : null);
    setPlanLoaded(true);
    setIdeas(ideasRes.status === 'fulfilled' ? ideasRes.value.ideas : null);
    setLoading(false);
  }, [client, id, t, enter, isLive, scope]);

  const reloadTasks = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'reload');
    try {
      const loadedTasks = await client.listTasks(id);
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setTasks(loadedTasks);
      setTasksError(null);
    } catch (err) {
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setTasksError(describeApiError(err, t).message);
    }
  }, [client, id, t, enter, isLive, scope]);

  const reloadPlan = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'plan');
    try {
      const loaded = await managementChat.plans(id);
      if (isLive(scope, attempt, 'plan')) {
        setPlan(loaded);
        setPlanLoaded(true);
      }
    } catch {
      if (isLive(scope, attempt, 'plan')) {
        setPlan(null);
        setPlanLoaded(true);
      }
    }
  }, [id, enter, isLive, scope]);

  // The initial load is driven by the useCallback identity; per-block errors
  // are honest and do not hide each other.
  useEffect(() => {
    void load();
  }, [load]);

  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'management');
    void client.getProject(id).then(updated => {
      if (isLive(scope, attempt, 'management')) setProject(updated);
    }).catch(err => {
      if (!isLive(scope, attempt, 'management')) return;
      setProject(null);
      setProjectError(describeApiError(err, t).message);
    });
    void reloadPlan();
  }, event => event.project_id === id && event.type === 'project.management_changed');
  useEventReload(() => void reloadTasks(), (event) => event.type.startsWith('task.'));
  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'ideas');
    void client.listIdeas(id).then((result) => {
      if (isLive(scope, attempt, 'ideas')) setIdeas(result.ideas);
    }).catch(() => { /* идеи не критичны для обзора */ });
  }, (event) => event.project_id === id && event.type.startsWith('idea.'));

  // Единый диалог создания задачи (CR-13). Создание выполняется в scope
  // страницы (CR-03); после подтверждения сервера открывается карточка
  // созданной задачи — без ложного optimistic success.
  async function handleCreate(payload: TaskCreatePayload): Promise<TaskCreateOutcome> {
    if (!id || !scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    const created = await client.createTask(id, {
      ...payload, ...(project?.role === 'owner' ? { spec_workflow: true } : {}),
    });
    if (!scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    return { task: created, planned: false, planError: null };
  }

  function handleCreated(outcome: TaskCreateOutcome) {
    if (!scopeMatches(scope)) {
      return;
    }
    navigate(`/tasks/${outcome.task.id}`);
  }

  const stageCounts = useMemo(() => {
    const counts = new Map<Task['state'], number>();
    TASK_STATES.forEach((state) => counts.set(state, 0));
    (tasks ?? []).forEach((task) => {
      if (task.archived) {
        return;
      }
      counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
    });
    return counts;
  }, [tasks]);

  const totalTasks = useMemo(
    () => (tasks ?? []).filter((task) => !task.archived).length,
    [tasks],
  );

  const attention = useMemo(() => {
    const list = (tasks ?? []).filter((task) => !task.archived);
    const review = list.filter((task) => task.state === 'in_review');
    const unassigned = list.filter(
      (task) => task.state === 'planned' && !task.assignee_participant_id,
    );
    return { review, unassigned };
  }, [tasks]);

  const planProgress = useMemo(() => {
    const active = plan?.active;
    if (!active) {
      return null;
    }
    const stages = active.content.stages;
    const completed = plan?.completed ?? {};
    const stagesDone = stages.filter((stage) => Boolean(completed[stage.stage_id])).length;
    const work = (plan?.stage_work ?? []).filter((item) => !item.archived);
    const accepted = work.filter((item) => item.state === 'done').length;
    return {
      version: active.number,
      stagesTotal: stages.length,
      stagesDone,
      tasksTotal: work.length,
      tasksAccepted: accepted,
    };
  }, [plan]);

  // Текущая цель проекта — ближайший незавершённый этап утверждённого плана.
  const currentGoal = useMemo(() => {
    const active = plan?.active;
    if (!active) return null;
    const completed = plan?.completed ?? {};
    const stages = [...active.content.stages].sort((a, b) => a.order - b.order);
    return stages.find((stage) => !completed[stage.stage_id]) ?? null;
  }, [plan]);

  const teamMembers = useMemo(
    () => project?.lead_candidates ?? [],
    [project],
  );

  const blockedTasks = useMemo(
    () => (structure?.tasks ?? []).filter((task) => task.blocked && !task.archived),
    [structure],
  );

  const maturedIdeas = useMemo(
    () => (ideas ?? []).filter((item) => item.status === 'matured'),
    [ideas],
  );

  if (loading && !project && projectError === null) {
    return <LoadingState label={t('po.loading')} />;
  }

  if (!project) {
    return (
      <div className="stack">
        <ErrorState
          description={projectError ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  return (
    <div className="stack overview-page" data-testid="project-overview">
      <TaskCreateDialog members={[]} nameFor={() => '—'}
        open={formOpen}
        target="idea"
        onClose={() => setFormOpen(false)}
        onCreate={handleCreate}
        onCreated={handleCreated}
      />

      <Panel
        title={t('po.tasksTitle')}
        actions={
          <Button variant="primary" onClick={() => setFormOpen(true)}>
            {t('po.newTask')}
          </Button>
        }
      >
        {tasksError ? <ErrorState description={tasksError} /> : null}
        <div
          className="task-bar"
          aria-hidden="true"
          data-testid="overview-task-bar"
        >
          {TASK_STATES.map((state) => {
            const count = stageCounts.get(state) ?? 0;
            if (!count) {
              return null;
            }
            return (
              <span
                key={state}
                className={`task-bar-seg state-${state}`}
                style={{ flexGrow: count, flexBasis: 0 }}
              />
            );
          })}
        </div>
        <div className="task-counts">
          {TASK_STATES.map((state) => (
            <Link
              key={state}
              className="metric click task-count"
              to={`/projects/${project.id}/board?stage=${state}`}
              aria-label={`${t(STATE_LABEL[state])} · ${t('po.stageAria')}`}
            >
              <small>{t(STATE_LABEL[state])}</small>
              <strong>{tasks === null ? '—' : stageCounts.get(state) ?? 0}</strong>
            </Link>
          ))}
        </div>
        <p className="hint">
          {t('po.tasksTotal')}: {tasks === null ? '—' : totalTasks}
        </p>
      </Panel>

      <div className="overview-columns">
        <div>
          <Panel
            title={t('po.planProgressTitle')}
            actions={
              <Link className="link" to={`/projects/${project.id}/plan`}>
                {t('po.planOpen')}
              </Link>
            }
          >
            {!planLoaded ? (
              <LoadingState label={t('common.loading')} />
            ) : planProgress ? (
              <div className="plan-progress" data-testid="overview-plan-progress">
                <p>
                  <strong>
                    {t('po.planVersion')} v{planProgress.version}
                  </strong>
                </p>
                <p>
                  {t('po.planStages')}: {planProgress.stagesDone} /{' '}
                  {planProgress.stagesTotal}
                </p>
                <p>
                  {t('po.planTasks')}: {planProgress.tasksAccepted} /{' '}
                  {planProgress.tasksTotal}
                </p>
              </div>
            ) : !project.management ? (
              <EmptyState description={t('po.planNotConnected')} />
            ) : (
              <EmptyState description={t('po.planNoApproved')} />
            )}
          </Panel>

          <Panel title={t('po.attentionTitle')}>
            {attention.review.length === 0 && attention.unassigned.length === 0
              && maturedIdeas.length === 0 ? (
              tasksError ? (
                <ErrorState description={tasksError} />
              ) : (
                <EmptyState description={t('po.attentionEmpty')} />
              )
            ) : (
              <ul className="event-list">
                {attention.review.map((task) => (
                  <li className="event-item" key={task.id}>
                    <div className="event-head">
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                      <span className="chip">{t('po.attentionReview')}</span>
                    </div>
                  </li>
                ))}
                {attention.unassigned.map((task) => (
                  <li className="event-item" key={task.id}>
                    <div className="event-head">
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                      <span className="chip">{t('po.attentionUnassigned')}</span>
                    </div>
                  </li>
                ))}
                {maturedIdeas.map((idea) => (
                  <li className="event-item" key={idea.id}>
                    <div className="event-head">
                      <Link
                        className="link"
                        to={`/projects/${project.id}/ideas?idea=${idea.id}`}
                      >
                        IDEA-{String(idea.number).padStart(3, '0')} {idea.title}
                      </Link>
                      <span className="chip">{t('po.attentionIdea')}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {structure && <Link className="link" to={`/projects/${id}/board?blocked=1`}>
              {t('structure.blocked')} · {structure.tasks.filter(row => row.blocked).length}
            </Link>}
            <p className="hint">{t('po.attentionNote')}</p>
          </Panel>

          {blockedTasks.length > 0 ? (
            <Panel title={t('po.blockedTitle')}>
              <ul className="event-list" data-testid="overview-blocked">
                {blockedTasks.map((task) => (
                  <li className="event-item" key={task.id}>
                    <div className="event-head">
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                      <span className="chip">{t('structure.blocked')}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          <Panel
            title={t('po.directionsTitle')}
            actions={
              <Link className="link" to={`/projects/${project.id}/board?view=tree`}>
                {t('po.openTasks')}
              </Link>
            }
          >
            {(structure?.directions ?? []).filter((item) => item.state !== 'archived').length === 0 ? (
              <EmptyState description={t('po.directionsEmpty')} />
            ) : (
              <ul className="event-list" data-testid="overview-directions">
                {(structure?.directions ?? [])
                  .filter((item) => item.state !== 'archived')
                  .map((item) => (
                    <li className="event-item" key={item.id}>
                      <div className="event-head">
                        <Link
                          className="link"
                          to={`/projects/${project.id}/board?view=tree&direction=${item.id}`}
                        >
                          {item.code} — {item.name}
                        </Link>
                        <span className="chip">
                          {t('structure.progress')} {item.done}/{item.total}
                        </span>
                        {item.blocked > 0 ? (
                          <span className="chip">
                            {t('structure.blocked')} {item.blocked}
                          </span>
                        ) : null}
                      </div>
                    </li>
                  ))}
              </ul>
            )}
          </Panel>

          <Panel
            title={t('po.teamTitle')}
            actions={
              <Link className="link" to={`/projects/${project.id}/team`}>
                {t('po.openTeam')}
              </Link>
            }
          >
            {teamMembers.length === 0 ? (
              <EmptyState description={t('po.teamEmpty')} />
            ) : (
              <ul className="event-list" data-testid="overview-team">
                {teamMembers.map((member) => (
                  <li className="event-item" key={member.id}>
                    <div className="event-head">
                      <span>{member.name}</span>
                      <span className="chip">
                        {member.kind === 'human' ? t('pt.kindHuman') : t('pt.kindAi')}
                      </span>
                      {project.management?.lead_id === member.id ? (
                        <span className="chip">{t('management.lead')}</span>
                      ) : null}
                      {project.management?.advisor_id === member.id ? (
                        <span className="chip">{t('management.advisor')}</span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title={t('po.goalTitle')}>
            {currentGoal ? (
              <div data-testid="overview-goal">
                <p>
                  <strong>{currentGoal.goal}</strong>
                </p>
                <p className="muted">
                  {t('po.goalStage')} {currentGoal.order} · {t('po.goalOf')}{' '}
                  {plan?.active?.content.stages.length ?? 0}
                </p>
                <Link className="link" to={`/projects/${project.id}/plan`}>
                  {t('po.goalOpen')}
                </Link>
              </div>
            ) : (
              <EmptyState description={t('po.goalEmpty')} />
            )}
          </Panel>
        </div>

        <div>
          <Panel title={t('po.pulseTitle')}>
            <div className="pulse-scroll" tabIndex={0} aria-label={t('po.pulseTitle')}>
              {id && <ProjectActivity key={id} projectId={id} limit={12} />}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
