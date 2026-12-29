import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import {
  TASK_STATES,
  type Colleague,
  type ModelBudget,
  type ModelRun,
  type Participant,
  type Project,
  type ProjectMember,
  type RiskLevel,
  type Task,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useScopeGuard } from '../app/useScopeGuard';
import { useEventReload } from '../app/useEventReload';
import { useTaskStructure } from '../components/TaskTree';
import { listRunsFull } from '../app/runStats';
import { summarizeExpenses } from '../app/money';
import {
  Avatar,
  DataTable,
  EmptyState,
  ErrorState,
  LoadingState,
  Metric,
  Panel,
  Tabs,
} from '../shared/ui';
import {
  buildColleagueIndex,
  portraitForParticipant,
} from '../shared/ui/portraits';

const TABS: TranslationKey[] = [
  'ps.tabOverview',
  'ps.tabTasks',
  'ps.tabColleagues',
  'ps.tabModels',
  'ps.tabExpenses',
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

const PROJECT_ROLE_LABEL: Record<string, TranslationKey> = {
  owner: 'team.roleOwner',
  admin: 'team.roleAdmin',
  member: 'team.roleMember',
  viewer: 'team.roleViewer',
};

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

function formatMoney(amount: string, currency: string): string {
  return `${amount} ${currency}`;
}

export function ProjectStatistics() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { data: structure } = useTaskStructure(id);
  const { t } = useI18n();
  const client = useApiClient();

  const [tab, setTab] = useState<TranslationKey>(TABS[0]);
  const [period, setPeriod] = useState<keyof typeof PERIOD_DAYS>('30');

  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const [budget, setBudget] = useState<ModelBudget | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetDenied, setBudgetDenied] = useState(false);

  const [runs, setRuns] = useState<ModelRun[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runsDenied, setRunsDenied] = useState(false);
  /** Серверный total по фильтру проекта; больше загруженного — выборка неполная. */
  const [runsTotal, setRunsTotal] = useState<number | null>(null);
  const [runsTruncated, setRunsTruncated] = useState(false);

  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [participants, setParticipants] = useState<Participant[] | null>(null);
  // Коллеги — только контекст портретов; отказ не ломает страницу (UX-01.1).
  const [colleagues, setColleagues] = useState<Colleague[]>([]);

  // Защита от гонок при смене проекта (CR-03).
  const { enter, isLive } = useScopeGuard();
  const scope = `project:${id ?? ''}`;
  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'tasks');
    void client.listTasks(id).then(items => {
      if (isLive(scope, attempt, 'tasks')) { setTasks(items); setTasksError(null); }
    }).catch(error => {
      if (isLive(scope, attempt, 'tasks')) setTasksError(describeApiError(error, t).message);
    });
  }, event => event.project_id === id && event.type.startsWith('task.'));

  // Смена scope сбрасывает ID-зависимые данные и ошибки.
  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setTasks(null);
    setTasksError(null);
    setBudget(null);
    setBudgetError(null);
    setBudgetDenied(false);
    setRuns(null);
    setRunsError(null);
    setRunsDenied(false);
    setRunsTotal(null);
    setRunsTruncated(false);
    setMembers(null);
    setParticipants(null);
    setColleagues([]);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope);
    setLoading(true);
    setProjectError(null);
    setTasksError(null);
    setBudgetError(null);
    setBudgetDenied(false);
    setRunsError(null);
    setRunsDenied(false);

    const settled = await Promise.allSettled([
      client.getProject(id),
      client.listTasks(id),
      client.getProjectBudget(id),
      // Серверная фильтрация по проекту и пагинация до total (CR-07):
      // первые 100 глобальных прогонов не являются статистикой проекта.
      listRunsFull(client, { projectId: id }),
      client.listProjectMembers(id),
    ]);

    const [projectRes, tasksRes, budgetRes, runsRes, membersRes] = settled;

    if (projectRes.status === 'fulfilled') {
      setProject(projectRes.value);
    } else {
      setProjectError(describeApiError(projectRes.reason, t).message);
      setLoading(false);
      return;
    }

    if (!isLive(scope, attempt)) {
      return;
    }

    if (tasksRes.status === 'fulfilled') {
      setTasks(tasksRes.value);
    } else {
      setTasks(null);
      setTasksError(describeApiError(tasksRes.reason, t).message);
    }

    if (budgetRes.status === 'fulfilled') {
      setBudget(budgetRes.value);
    } else {
      setBudget(null);
      const described = describeApiError(budgetRes.reason, t);
      setBudgetDenied(described.code === 'http_403' || described.code === 'insufficient_role');
      setBudgetError(described.message);
    }

    if (runsRes.status === 'fulfilled') {
      setRuns(runsRes.value.runs);
      setRunsTotal(runsRes.value.total);
      setRunsTruncated(runsRes.value.truncated);
    } else {
      setRuns(null);
      setRunsTotal(null);
      setRunsTruncated(false);
      const described = describeApiError(runsRes.reason, t);
      setRunsDenied(described.code === 'http_403' || described.code === 'insufficient_role');
      setRunsError(described.message);
    }

    if (membersRes.status === 'fulfilled') {
      setMembers(membersRes.value);
    } else {
      setMembers(null);
    }

    // Каталог участников может быть закрыт правами; коллеги — только контекст
    // портретов, их отказ не ломает страницу (резервный хэш).
    const [participantsRes, colleaguesRes] = await Promise.allSettled([
      client.listParticipants(),
      client.listColleagues(),
    ]);
    if (!isLive(scope, attempt)) {
      return;
    }
    setParticipants(
      participantsRes.status === 'fulfilled' ? participantsRes.value : null,
    );
    setColleagues(colleaguesRes.status === 'fulfilled' ? colleaguesRes.value : []);
    if (isLive(scope, attempt)) {
      setLoading(false);
    }
  }, [client, id, t, enter, isLive, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const days = PERIOD_DAYS[period];

  const createdInPeriod = useMemo(
    () =>
      (tasks ?? []).filter(
        (task) => task.created_at !== null && withinDays(task.created_at, days),
      ).length,
    [tasks, days],
  );
  const doneInPeriod = useMemo(
    () =>
      (tasks ?? []).filter(
        (task) => task.done_at !== null && withinDays(task.done_at, days),
      ).length,
    [tasks, days],
  );

  const stageCounts = useMemo(() => {
    const counts = new Map<Task['state'], number>();
    TASK_STATES.forEach((state) => counts.set(state, 0));
    (tasks ?? []).forEach((task) => counts.set(task.state, (counts.get(task.state) ?? 0) + 1));
    return counts;
  }, [tasks]);

  const riskCounts = useMemo(() => {
    const counts = new Map<RiskLevel, number>();
    RISKS.forEach((risk) => counts.set(risk, 0));
    (tasks ?? []).forEach((task) => counts.set(task.risk, (counts.get(task.risk) ?? 0) + 1));
    return counts;
  }, [tasks]);

  // Период применяется и к прогонам моделей (CR-07): считается по времени
  // создания прогона, «всё время» не фильтрует.
  const periodRuns = useMemo(() => {
    const list = runs ?? [];
    return days === null
      ? list
      : list.filter((run) => run.created_at !== null && withinDays(run.created_at, days));
  }, [runs, days]);

  const runStats = useMemo(() => {
    return {
      total: periodRuns.length,
      ok: periodRuns.filter((run) => run.status === 'ok').length,
      error: periodRuns.filter((run) => run.status === 'error' || run.status === 'timeout').length,
      blocked: periodRuns.filter((run) => run.status === 'blocked').length,
    };
  }, [periodRuns]);

  // Суммы строго по валютам (CR-07): разные валюты не складываются, стоимость
  // складывается точно на строках, без float-артефактов.
  const expenses = useMemo(() => summarizeExpenses(periodRuns), [periodRuns]);

  const memberRows = useMemo(
    () =>
      (members ?? []).map((member) => ({
        member,
        participant:
          participants?.find((entry) => entry.id === member.participant_id) ?? null,
      })),
    [members, participants],
  );

  // Индекс строится один раз, а не на каждый рендер строки списка.
  const colleagueIndex = useMemo(() => buildColleagueIndex(colleagues), [colleagues]);

  const nameOf = useCallback(
    (participantId: string | null) => {
      if (!participantId) {
        return '—';
      }
      return (
        participants?.find((entry) => entry.id === participantId)?.display_name ??
        participantId.slice(0, 8)
      );
    },
    [participants],
  );

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  if (!project) {
    return (
      <div className="stack">
        <h1>{t('ps.title')}</h1>
        <ErrorState
          description={projectError ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  const metricsNotReady = (
    <>
      <p className="muted" role="status">
        {t('ps.notCalculated')}
      </p>
      <p className="muted">{t('ps.unknownExpenses')}</p>
    </>
  );

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>
            {t('ps.title')} · {project.name}
          </h1>
          <p className="muted">{t('ps.subtitle')}</p>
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

      <Tabs
        tabs={TABS.map((key) => ({ id: key, label: t(key) }))}
        active={tab}
        onChange={(id) => setTab(id as TranslationKey)}
        ariaLabel={t('ps.title')}
      />

      {tasksError ? <ErrorState description={tasksError} /> : null}
      <p className="hint">{t('ps.sampleNote')} {t('ps.periodNote')}</p>

      {(tab === 'ps.tabOverview' || tab === 'ps.tabTasks') && tasks !== null ? (
        <>
          <div className="metrics">
            <Metric label={t('ps.metricTotal')} value={tasks.length} />
            <Metric label={t('ps.metricCreated')} value={createdInPeriod} />
            <Metric label={t('ps.metricDone')} value={doneInPeriod} />
            <Metric label={t('structure.blocked')} value={structure?.tasks.filter(item => item.blocked).length ?? '—'} />
          </div>
          {structure && <Panel title={t('structure.directionProgress')}>
            <ul className="event-list">
              {structure.directions.map(item => <li className="event-item" key={item.id}>
                <span>{item.code} — {item.name}</span> <strong>{item.done}/{item.total}</strong>
              </li>)}
              <li className="event-item">{t('structure.none')} <strong>{structure.unassigned.done}/{structure.unassigned.total}</strong></li>
            </ul>
            {structure.plan && <p>{t('structure.planProgress')} · {structure.plan.completed}/{structure.plan.total}</p>}
          </Panel>}
          <div className="overview-columns">
            <Panel title={t('ps.stagesTitle')}>
              <ul className="event-list">
                {TASK_STATES.map((state) => (
                  <li className="event-item" key={state}>
                    <div className="event-head">
                      <span>{t(STATE_LABEL[state])}</span>
                      <span className="chip">{stageCounts.get(state) ?? 0}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
            <Panel title={t('ps.riskTitle')}>
              <ul className="event-list">
                {RISKS.map((risk) => (
                  <li className="event-item" key={risk}>
                    <div className="event-head">
                      <span>{t(`risk.${risk}` as TranslationKey)}</span>
                      <span className="chip">{riskCounts.get(risk) ?? 0}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        </>
      ) : null}
      {tab === 'ps.tabTasks' && tasks === null && !tasksError ? (
        <LoadingState label={t('common.loading')} />
      ) : null}

      {tab === 'ps.tabOverview' && tasks === null && !tasksError ? (
        <div className="metrics">
          <Metric label={t('ps.metricTotal')} value="—" />
          <Metric label={t('ps.metricCreated')} value="—" />
          <Metric label={t('ps.metricDone')} value="—" />
          <Metric label={t('ps.notCalculated')} value="—" />
        </div>
      ) : null}

      {tab === 'ps.tabColleagues' ? (
        <>
          {members === null ? (
            <ErrorState description={t('po.membersError')} />
          ) : memberRows.length === 0 ? (
            <EmptyState description={t('team.noMembers')} />
          ) : (
            <>
              <DataTable
                rows={memberRows}
                getRowId={(row) => row.member.participant_id}
                ariaLabel={t('ps.tabColleagues')}
                minWidth={560}
                emptyMessage={t('team.noMembers')}
                columns={[
                  {
                    key: 'name',
                    header: t('pt.colName'),
                    render: (row) => (
                      <span className="row">
                        <Avatar
                          name={row.participant?.display_name ?? row.member.participant_id}
                          size={30}
                          portrait={
                            row.participant
                              ? portraitForParticipant(row.participant, colleagueIndex)
                              : undefined
                          }
                        />
                        {row.participant?.display_name ?? nameOf(row.member.participant_id)}
                      </span>
                    ),
                    sortValue: (row) =>
                      row.participant?.display_name ?? row.member.participant_id,
                  },
                  {
                    key: 'role',
                    header: t('pt.colRole'),
                    render: (row) =>
                      PROJECT_ROLE_LABEL[row.member.role]
                        ? t(PROJECT_ROLE_LABEL[row.member.role])
                        : row.member.role,
                  },
                  {
                    key: 'kind',
                    header: t('pt.colKind'),
                    render: (row) =>
                      row.participant
                        ? row.participant.kind === 'human'
                          ? t('pt.kindHuman')
                          : t('pt.kindAi')
                        : t('pt.kindUnknown'),
                  },
                ]}
              />
              <p className="hint">{t('ps.membersNote')}</p>
            </>
          )}
          <p className="muted" role="status">
            {t('ps.noRating')}
          </p>
          {metricsNotReady}
        </>
      ) : null}

      {tab === 'ps.tabModels' || tab === 'ps.tabExpenses' ? (
        <Panel title={t('ps.runsTitle')}>
          {runsDenied ? (
            <ErrorState description={t('ps.runsDenied')} />
          ) : runsError ? (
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
                  label={t('ps.runsTotal')}
                  value={
                    runsTruncated && runsTotal !== null
                      ? `${runStats.total} / ${runsTotal}`
                      : runStats.total
                  }
                />
                <Metric label={t('ps.runsOk')} value={runStats.ok} />
                <Metric label={t('ps.runsError')} value={runStats.error} />
                <Metric label={t('ps.runsBlocked')} value={runStats.blocked} />
              </div>
              {runsTruncated ? (
                <p className="hint" role="status">
                  {t('ps.runsTruncated')
                    .replace('{loaded}', String(runStats.total))
                    .replace('{total}', String(runsTotal ?? runStats.total))}
                </p>
              ) : null}
              <p className="hint">{t('ps.periodRunsNote')}</p>
            </>
          )}
        </Panel>
      ) : null}

      {tab === 'ps.tabExpenses' ? (
        <>
          <Panel title={t('ps.budgetTitle')}>
            {budgetDenied ? (
              <ErrorState description={t('ps.budgetDenied')} />
            ) : budgetError && budget === null ? (
              <ErrorState
                description={budgetError}
                onRetry={() => void load()}
                retryLabel={t('common.retry')}
              />
            ) : budget === null ? (
              <EmptyState description={t('ps.budgetMissing')} />
            ) : (
              <div className="metrics">
                <Metric
                  label={t('gateway.budget.limit')}
                  value={formatMoney(budget.limit_amount, budget.currency)}
                />
                <Metric
                  label={t('gateway.budget.spent')}
                  value={formatMoney(budget.spent_amount, budget.currency)}
                />
                <Metric label={t('ps.notCalculated')} value="—" />
                <Metric label={t('pset.budgetUpdated')} value={budget.updated_at ?? '—'} />
              </div>
            )}
          </Panel>
          <p className="muted" role="status">
            {t('ps.unknownExpenses')}
          </p>
          {runs !== null ? (
            // Различаются «нет известных расходов» и ноль (CR-07): без
            // известной стоимости ноль не показывается.
            expenses.hasKnown ? (
              <div data-testid="known-expenses">
                <p className="muted">{t('ps.expensesByCurrency')}:</p>
                <ul className="event-list">
                  {expenses.byCurrency.map((entry) => (
                    <li className="event-item" key={entry.currency}>
                      <div className="event-head">
                        <span className="chip">{entry.currency}</span>
                        <span className="muted">
                          {t('gateway.runs.cost')}: {entry.total}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
                {expenses.unknownCount > 0 ? (
                  <p className="muted">
                    {t('ps.unknownExpenses')} ({expenses.unknownCount})
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="muted" role="status">
                {t('ps.expensesNone')}
              </p>
            )
          ) : null}
          {metricsNotReady}
        </>
      ) : null}

      {tab === 'ps.tabModels' ? metricsNotReady : null}
    </div>
  );
}
