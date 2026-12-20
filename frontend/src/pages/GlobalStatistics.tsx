import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeApiError } from '../api/errors';
import type {
  Colleague,
  ModelBudget,
  ModelRun,
  Participant,
  RiskLevel,
  Task,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useProjects } from '../app/ProjectsProvider';
import { loadProjectTasks, sumByState } from '../app/projectData';
import { useScopeGuard } from '../app/useScopeGuard';
import { listRunsFull } from '../app/runStats';
import { summarizeExpenses } from '../app/money';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  DataTable,
  EmptyState,
  ErrorState,
  LoadingState,
  Metric,
  Panel,
  Tabs,
} from '../shared/ui';

const TABS: TranslationKey[] = [
  'gs.tabOverview',
  'gs.tabProjects',
  'gs.tabTasks',
  'gs.tabExpenses',
  'gs.tabColleagues',
];

const PERIOD_DAYS: Record<string, number | null> = {
  '7': 7,
  '30': 30,
  '90': 90,
  all: null,
};

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

const RISKS: RiskLevel[] = ['low', 'medium', 'high', 'critical'];

const PROJECT_STAGE_ORDER: Task['state'][] = ['idea', 'planned', 'in_progress', 'in_review'];

interface ProjectBudgetEntry {
  projectId: string;
  budget: ModelBudget | null;
  failed: boolean;
}

function withinDays(value: string | null, days: number | null): boolean {
  if (days === null) {
    return true;
  }
  if (!value) {
    return false;
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    return false;
  }
  return Date.now() - time <= days * 24 * 60 * 60 * 1000;
}

function money(amount: string, currency: string): string {
  return `${amount} ${currency}`;
}

export function GlobalStatistics() {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const { projects, error: projectsError, reload: reloadProjects } = useProjects();

  const [tab, setTab] = useState<TranslationKey>(TABS[0]);
  const [period, setPeriod] = useState<keyof typeof PERIOD_DAYS>('30');

  const [tasks, setTasks] = useState<Awaited<
    ReturnType<typeof loadProjectTasks>
  > | null>(null);
  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);
  const [colleaguesError, setColleaguesError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[] | null>(null);
  const [budgets, setBudgets] = useState<ProjectBudgetEntry[]>([]);
  const [budgetsPartial, setBudgetsPartial] = useState(false);
  const [installationBudget, setInstallationBudget] = useState<ModelBudget | null>(null);
  const [installationBudgetError, setInstallationBudgetError] = useState<string | null>(null);
  const [runs, setRuns] = useState<ModelRun[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runsTotal, setRunsTotal] = useState<number | null>(null);
  const [runsTruncated, setRunsTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  // Полный экран загрузки — только первый раз; обновления идут в фоне,
  // чтобы заголовок и доступные метрики не исчезали на время перезагрузки.
  const initialLoad = useRef(true);

  // Защита от гонок параллельных перезагрузок (CR-03).
  const { enter, isLive } = useScopeGuard();

  const isAdmin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );

  const load = useCallback(async () => {
    const initial = initialLoad.current;
    if (initial) {
      setLoading(true);
    }
    const attempt = enter('global-statistics');
    const settled = await Promise.allSettled([
      loadProjectTasks(client, projects),
      client.listColleagues(),
      client.listParticipants(),
    ]);
    if (!isLive('global-statistics', attempt)) {
      return;
    }
    const [tasksRes, colleaguesRes, participantsRes] = settled;

    setTasks(tasksRes.status === 'fulfilled' ? tasksRes.value : null);
    if (colleaguesRes.status === 'fulfilled') {
      setColleagues(colleaguesRes.value);
      setColleaguesError(null);
    } else {
      setColleagues(null);
      setColleaguesError(t('gs.colleaguesDenied'));
    }
    setParticipants(
      participantsRes.status === 'fulfilled' ? participantsRes.value : null,
    );

    // Бюджеты проектов: отказ по проекту честно даёт «—», не ноль.
    const budgetSettled = await Promise.allSettled(
      projects.map((project) => client.getProjectBudget(project.id)),
    );
    if (!isLive('global-statistics', attempt)) {
      return;
    }
    const entries: ProjectBudgetEntry[] = projects.map((project, index) => {
      const entry = budgetSettled[index];
      return {
        projectId: project.id,
        budget: entry.status === 'fulfilled' ? entry.value : null,
        failed: entry.status === 'rejected',
      };
    });
    setBudgets(entries);
    setBudgetsPartial(entries.some((entry) => entry.failed));

    // Установочный бюджет и прогоны моделей — только администратор.
    if (isAdmin) {
      const [budgetRes, runsRes] = await Promise.allSettled([
        client.getInstallationBudget(),
        // Полная выборка с ограниченной пагинацией до серверного total (CR-07).
        listRunsFull(client, { maxPages: 10 }),
      ]);
      if (!isLive('global-statistics', attempt)) {
        return;
      }
      if (budgetRes.status === 'fulfilled') {
        setInstallationBudget(budgetRes.value);
        setInstallationBudgetError(null);
      } else {
        setInstallationBudget(null);
        setInstallationBudgetError(describeApiError(budgetRes.reason, t).message);
      }
      if (runsRes.status === 'fulfilled') {
        setRuns(runsRes.value.runs);
        setRunsTotal(runsRes.value.total);
        setRunsTruncated(runsRes.value.truncated);
        setRunsError(null);
      } else {
        setRuns(null);
        setRunsTotal(null);
        setRunsTruncated(false);
        setRunsError(describeApiError(runsRes.reason, t).message);
      }
    } else {
      setInstallationBudget(null);
      setInstallationBudgetError(null);
      setRuns(null);
      setRunsTotal(null);
      setRunsTruncated(false);
      setRunsError(null);
    }
    if (isLive('global-statistics', attempt) && initial) {
      initialLoad.current = false;
      setLoading(false);
    }
  }, [client, projects, isAdmin, t, enter, isLive]);

  useEffect(() => {
    void load();
  }, [load]);

  const days = PERIOD_DAYS[period];
  const groups = tasks?.groups ?? [];

  const createdInPeriod = useMemo(
    () =>
      groups.flatMap((group) => group.tasks).filter(
        (task) => task.created_at !== null && withinDays(task.created_at, days),
      ).length,
    [groups, days],
  );
  const doneInPeriod = useMemo(
    () =>
      groups.flatMap((group) => group.tasks).filter(
        (task) => task.done_at !== null && withinDays(task.done_at, days),
      ).length,
    [groups, days],
  );

  const stageCounts = useMemo(() => {
    const counts = new Map<Task['state'], number>();
    (['idea', 'planned', 'in_progress', 'in_review', 'done'] as Task['state'][]).forEach(
      (state) => counts.set(state, sumByState(groups, state)),
    );
    return counts;
  }, [groups]);

  const riskCounts = useMemo(() => {
    const counts = new Map<RiskLevel, number>();
    RISKS.forEach((risk) => counts.set(risk, 0));
    groups
      .flatMap((group) => group.tasks)
      .forEach((task) => counts.set(task.risk, (counts.get(task.risk) ?? 0) + 1));
    return counts;
  }, [groups]);

  const colleaguesStats = useMemo(() => {
    const list = colleagues ?? [];
    return {
      active: list.filter((colleague) => colleague.status === 'active').length,
      disabled: list.filter((colleague) => colleague.status === 'disabled').length,
      denied: colleagues === null,
    };
  }, [colleagues]);

  // Период применяется и к прогонам моделей (CR-07): по времени запуска.
  const periodRuns = useMemo(() => {
    const list = runs ?? [];
    return days === null
      ? list
      : list.filter((run) => run.created_at !== null && withinDays(run.created_at, days));
  }, [runs, days]);

  const runStats = useMemo(() => {
    // Суммы строго по валютам, стоимость складывается точно на строках (CR-07).
    const expenses = summarizeExpenses(periodRuns);
    return {
      total: periodRuns.length,
      expenses,
    };
  }, [periodRuns]);

  const budgetFor = useCallback(
    (projectId: string) => budgets.find((entry) => entry.projectId === projectId) ?? null,
    [budgets],
  );

  const tasksInPeriod = useCallback(
    (group: (typeof groups)[number]) =>
      group.tasks.filter(
        (task) => task.created_at !== null && withinDays(task.created_at, days),
      ).length,
    [days],
  );

  const tasksTotalKnown = tasks !== null;
  const metricsPartial = projectsError !== null || tasks === null || (tasks?.failedCount ?? 0) > 0;

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('gs.title')}</h1>
          <p className="muted">{t('gs.subtitle')}</p>
        </div>
        <label className="field">
          <span>{t('ps.period')}</span>
          <select
            value={period}
            onChange={(event) =>
              setPeriod(event.target.value as keyof typeof PERIOD_DAYS)
            }
          >
            <option value="7">{t('ps.period7')}</option>
            <option value="30">{t('ps.period30')}</option>
            <option value="90">{t('ps.period90')}</option>
            <option value="all">{t('ps.periodAll')}</option>
          </select>
        </label>
      </div>

      <p className="hint">{t('gs.scopeNote')} {t('gs.unitsNote')}</p>
      {projectsError ? <ErrorState description={projectsError} onRetry={reloadProjects} retryLabel={t('common.retry')} /> : null}
      {metricsPartial ? (
        <p className="muted" role="status">
          {t('gs.partialNote')}
        </p>
      ) : null}
      {budgetsPartial ? <p className="hint">{t('gs.budgetsPartialNote')}</p> : null}
      {!isAdmin ? <p className="hint">{t('gs.adminOnly')}</p> : null}

      <Tabs
        tabs={TABS.map((key) => ({ id: key, label: t(key) }))}
        active={tab}
        onChange={(id) => setTab(id as TranslationKey)}
        ariaLabel={t('gs.title')}
      />

      {tab === 'gs.tabOverview' || tab === 'gs.tabTasks' ? (
        <>
          <div className="metrics">
            <Metric label={t('gs.metricProjects')} value={projects.length} />
            <Metric
              label={t('gs.metricTasks')}
              value={tasksTotalKnown ? groups.reduce((sum, group) => sum + group.tasks.length, 0) : '—'}
            />
            <Metric
              label={t('gs.metricCreated')}
              value={tasksTotalKnown ? createdInPeriod : '—'}
            />
            <Metric
              label={t('gs.metricDone')}
              value={tasksTotalKnown ? doneInPeriod : '—'}
            />
          </div>
          <div className="overview-columns">
            <Panel title={t('gs.stagesTitle')}>
              <ul className="event-list">
                {(['idea', 'planned', 'in_progress', 'in_review', 'done'] as Task['state'][]).map(
                  (state) => (
                    <li className="event-item" key={state}>
                      <div className="event-head">
                        <span>{t(STATE_LABEL[state])}</span>
                        <span className="chip">
                          {tasksTotalKnown ? stageCounts.get(state) ?? 0 : '—'}
                        </span>
                      </div>
                    </li>
                  ),
                )}
              </ul>
            </Panel>
            <Panel title={t('gs.riskTitle')}>
              <ul className="event-list">
                {RISKS.map((risk) => (
                  <li className="event-item" key={risk}>
                    <div className="event-head">
                      <span>{t(`risk.${risk}` as TranslationKey)}</span>
                      <span className="chip">
                        {tasksTotalKnown ? riskCounts.get(risk) ?? 0 : '—'}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
          <p className="muted" role="status">
            {t('ps.notCalculated')}
          </p>
        </>
      ) : null}

      {tab === 'gs.tabProjects' || tab === 'gs.tabExpenses' ? (
        <Panel title={t('gs.projectsTable')}>
          {projects.length === 0 ? (
            <EmptyState description={t('projects.empty')} />
          ) : (
            <DataTable
              rows={projects}
              getRowId={(project) => project.id}
              ariaLabel={t('gs.projectsTable')}
              minWidth={720}
              emptyMessage={t('projects.empty')}
              columns={[
                {
                  key: 'name',
                  header: t('gs.colProject'),
                  render: (project) => project.name,
                  sortValue: (project) => project.name,
                },
                {
                  key: 'stages',
                  header: t('gs.colStages'),
                  render: (project) => {
                    const group = groups.find((entry) => entry.project.id === project.id);
                    if (!group || group.failed) {
                      return '—';
                    }
                    return PROJECT_STAGE_ORDER.map(
                      (state) => `${t(STATE_LABEL[state])}: ${group.tasks.filter((task) => task.state === state).length}`,
                    ).join(' · ');
                  },
                },
                {
                  key: 'tasksPeriod',
                  header: `${t('gs.colTasksPeriod')} — ${
                    period === '7'
                      ? t('ps.period7')
                      : period === '30'
                        ? t('ps.period30')
                        : period === '90'
                          ? t('ps.period90')
                          : t('ps.periodAll')
                  }`,
                  render: (project) => {
                    const group = groups.find((entry) => entry.project.id === project.id);
                    if (!group || group.failed) {
                      return '—';
                    }
                    return tasksInPeriod(group);
                  },
                },
                {
                  key: 'budget',
                  header: t('gs.colBudget'),
                  render: (project) => {
                    const entry = budgetFor(project.id);
                    if (!entry || entry.failed || !entry.budget) {
                      return '—';
                    }
                    return `${money(entry.budget.spent_amount, entry.budget.currency)} / ${money(entry.budget.limit_amount, entry.budget.currency)}`;
                  },
                },
              ]}
            />
          )}
        </Panel>
      ) : null}

      {tab === 'gs.tabExpenses' ? (
        <>
          {isAdmin ? (
            <Panel title={t('gs.installationBudget')}>
              {installationBudgetError ? (
                <ErrorState
                  description={installationBudgetError}
                  onRetry={() => void load()}
                  retryLabel={t('common.retry')}
                />
              ) : installationBudget ? (
                <div className="metrics">
                  <Metric
                    label={t('gateway.budget.limit')}
                    value={money(installationBudget.limit_amount, installationBudget.currency)}
                  />
                  <Metric
                    label={t('gateway.budget.spent')}
                    value={money(installationBudget.spent_amount, installationBudget.currency)}
                  />
                  <Metric label={t('ps.notCalculated')} value="—" />
                </div>
              ) : (
                <EmptyState description={t('ps.budgetMissing')} />
              )}
            </Panel>
          ) : null}
          {isAdmin ? (
            <Panel title={t('gs.modelRuns')}>
              {runsError ? (
                <ErrorState
                  description={runsError}
                  onRetry={() => void load()}
                  retryLabel={t('common.retry')}
                />
              ) : runs === null ? (
                <LoadingState label={t('common.loading')} />
              ) : (
                <>
                  <div className="metrics">
                    <Metric
                      label={t('gs.runsTotal')}
                      value={
                        runsTruncated && runsTotal !== null
                          ? `${runStats.total} / ${runsTotal}`
                          : runStats.total
                      }
                    />
                    {runStats.expenses.hasKnown ? (
                      runStats.expenses.byCurrency.map((entry) => (
                        <Metric
                          key={entry.currency}
                          label={`${t('gs.runsCost')} — ${entry.currency}`}
                          value={entry.total}
                        />
                      ))
                    ) : (
                      <Metric label={t('gs.runsCost')} value={t('ps.expensesNone')} />
                    )}
                    <Metric label={t('ps.notCalculated')} value="—" />
                  </div>
                  {runsTruncated ? (
                    <p className="hint" role="status">
                      {t('gs.runsTruncated')
                        .replace('{loaded}', String(runStats.total))
                        .replace('{total}', String(runsTotal ?? runStats.total))}
                    </p>
                  ) : null}
                  {runStats.expenses.unknownCount > 0 ? (
                    <p className="hint">
                      {t('gs.unknownExpenses')} ({runStats.expenses.unknownCount})
                    </p>
                  ) : null}
                  <p className="hint">{t('ps.periodRunsNote')}</p>
                </>
              )}
              <p className="hint">{t('gs.unknownExpenses')}</p>
            </Panel>
          ) : null}
          <p className="muted" role="status">
            {t('ps.unknownExpenses')} {t('gs.unknownExpenses')}
          </p>
        </>
      ) : null}

      {tab === 'gs.tabColleagues' ? (
        <>
          <div className="metrics">
            <Metric
              label={t('gs.colleaguesAi')}
              value={colleaguesStats.denied ? '—' : colleaguesStats.active}
            />
            <Metric
              label={t('gs.colleaguesDisabled')}
              value={colleaguesStats.denied ? '—' : colleaguesStats.disabled}
            />
            <Metric
              label={t('gs.colleaguesHumans')}
              value={participants === null ? '—' : participants.filter((entry) => !entry.archived && entry.kind === 'human').length}
            />
          </div>
          {colleaguesStats.denied ? (
            <ErrorState description={colleaguesError ?? t('gs.colleaguesDenied')} />
          ) : null}
          {participants === null ? (
            <p className="muted" role="status">
              {t('gs.participantsDenied')}
            </p>
          ) : null}
          <p className="muted" role="status">
            {t('ps.noRating')}
          </p>
          <p className="muted" role="status">
            {t('ps.notCalculated')}
          </p>
        </>
      ) : null}
    </div>
  );
}
