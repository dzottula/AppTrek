import { useCallback, useEffect, useState } from 'react';
import type { ModelRun } from '../../api/types';
import { describeApiError } from '../../api/errors';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import { formatDateTime } from '../dates';
import type { InstallationBudget } from './useInstallationBudget';
import {
  EmptyState,
  ErrorState,
  FormField,
  LoadingState,
} from '../../shared/ui';

interface BudgetSectionProps {
  budget: InstallationBudget;
  /** Incremented by the sticky action bar to request a reload. */
  refreshTick: number;
}

/**
 * «Бюджет и лимиты»: the installation budget is edited through the shared
 * sticky action bar (cancel/save live there). The runs table shows only
 * server-confirmed values; unknown costs are shown as «—», never as zero.
 */
export function BudgetSection({ budget, refreshTick }: BudgetSectionProps) {
  const { t, lang } = useI18n();
  const client = useApiClient();

  const [runs, setRuns] = useState<ModelRun[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);

  const loadRuns = useCallback(async () => {
    setRunsError(null);
    try {
      const page = await client.listModelRuns(20, 0);
      setRuns(page.runs);
    } catch (err) {
      setRuns([]);
      setRunsError(describeApiError(err, t).message);
    }
  }, [client, t]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns, refreshTick]);

  if (budget.phase === 'idle' || budget.phase === 'loading') {
    return <LoadingState label={t('common.loading')} />;
  }

  if (budget.phase === 'denied') {
    return <ErrorState description={t('pset.budgetLoadDenied')} />;
  }

  if (budget.phase === 'error') {
    return (
      <ErrorState
        description={t('common.error')}
        onRetry={budget.reload}
        retryLabel={t('common.retry')}
      />
    );
  }

  const currency = budget.budget?.currency ?? 'USD';
  const limitAmount = budget.budget ? Number(budget.budget.limit_amount) : 0;
  const spentAmount = budget.budget ? Number(budget.budget.spent_amount) : 0;
  const progress =
    limitAmount > 0 ? Math.min(100, Math.floor((spentAmount / limitAmount) * 100)) : null;

  return (
    <div className="stack">
      {budget.budget === null ? (
        <EmptyState description={t('settings.budgetMissing')} />
      ) : null}

      <FormField
        label={t('gateway.budget.limit')}
        htmlFor="settings-budget-limit"
        unit={currency}
        help={t('pset.budgetHelp')}
        error={
          budget.limitInput !== '' && !budget.limitValid
            ? t('pset.budgetLimitInvalid')
            : undefined
        }
      >
        <input
          id="settings-budget-limit"
          value={budget.limitInput}
          onChange={(event) => budget.setLimitInput(event.target.value)}
          inputMode="decimal"
        />
      </FormField>

      <div className="metrics">
        <div className="panel metric">
          <small>{t('settings.budgetCommitted')}</small>
          <strong>
            {budget.budget ? budget.budget.spent_amount : '—'} {currency}
          </strong>
          <p className="hint">{t('settings.budgetReservedNote')}</p>
          {limitAmount > 0 && spentAmount * 100 >= 80 * limitAmount && spentAmount < limitAmount && (
            <p role="status">{t('settings.budgetWarning')}</p>
          )}
          {budget.budget && spentAmount >= limitAmount && (
            <p role="alert">{t('settings.budgetReached')}</p>
          )}
          {progress !== null ? (
            <div
              className="bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
            >
              <i style={{ width: `${progress}%` }} />
            </div>
          ) : !budget.budget ? (
            <small className="muted">{t('settings.budgetProgressNone')}</small>
          ) : null}
        </div>
      </div>

      <p className="muted">
        {t('pset.budgetUpdated')}:{' '}
        {budget.budget ? formatDateTime(budget.budget.updated_at, lang) : '—'}
      </p>

      <section className="stack">
        <h3>{t('gateway.runs.title')}</h3>
        {runsError ? <ErrorState description={runsError} /> : null}
        {runs === null ? (
          <LoadingState label={t('gateway.loading')} />
        ) : runs.length === 0 ? (
          <EmptyState description={t('gateway.runs.empty')} />
        ) : (
          <table className="card" data-testid="settings-runs-table">
            <thead>
              <tr>
                <th>{t('gateway.runs.model')}</th>
                <th>{t('gateway.runs.status')}</th>
                <th>{t('gateway.runs.latency')}</th>
                <th>{t('gateway.runs.cost')}</th>
                <th>{t('gateway.runs.when')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td>{run.actual_model_id}</td>
                  <td>{t(`gateway.runs.status.${run.status}`)}</td>
                  <td>
                    {run.latency_ms === null ? '—' : `${run.latency_ms} ms`}
                  </td>
                  <td>
                    {run.cost_amount === null
                      ? '—'
                      : `${run.cost_amount} ${run.currency ?? ''}`}
                  </td>
                  <td>{formatDateTime(run.created_at, lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
