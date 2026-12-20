import { useCallback, useEffect, useState } from 'react';
import type {
  AppTrekApiClient,
  HealthResponse,
  ReadyResponse,
  VersionResponse,
} from '../../api/client';
import { describeApiError } from '../../api/errors';
import type { Job } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import { formatDateTime } from '../dates';
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '../../shared/ui';

type LoadPhase<T> =
  | { phase: 'loading' }
  | { phase: 'ok'; data: T }
  | { phase: 'error'; message: string };

interface DiagnosticsSectionProps {
  /** Incremented by the sticky action bar to request a reload. */
  refreshTick: number;
}

function StatusCard<T>({
  testId,
  label,
  state,
  describe,
}: {
  testId: string;
  label: string;
  state: LoadPhase<T>;
  describe: (data: T) => string;
}) {
  const { t } = useI18n();
  let text: string;
  let title: string | undefined;
  if (state.phase === 'loading') {
    text = t('status.loading');
  } else if (state.phase === 'ok') {
    text = describe(state.data);
  } else {
    text = t('status.error');
    title = state.message;
  }
  return (
    <div className={`status-card status-${state.phase}`} data-testid={testId} title={title}>
      <span className="status-label">{label}</span>
      <span className="status-value">{text}</span>
      <span className="dot" aria-hidden="true" />
      {state.phase === 'error' ? (
        <span className="muted">{state.message}</span>
      ) : null}
    </div>
  );
}

/**
 * «Диагностика»: honest liveness/readiness/version cards and the job queue.
 * Errors are shown as errors — never as a fake "ok". Not a Grafana
 * replacement; the secret-free export API is not connected.
 */
export function DiagnosticsSection({ refreshTick }: DiagnosticsSectionProps) {
  const { t, lang } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [health, setHealth] = useState<LoadPhase<HealthResponse>>({ phase: 'loading' });
  const [ready, setReady] = useState<LoadPhase<ReadyResponse>>({ phase: 'loading' });
  const [version, setVersion] = useState<LoadPhase<VersionResponse>>({ phase: 'loading' });
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobsDenied, setJobsDenied] = useState(false);

  const load = useCallback(async () => {
    setHealth({ phase: 'loading' });
    setReady({ phase: 'loading' });
    setVersion({ phase: 'loading' });
    setJobs(null);
    setJobsError(null);
    setJobsDenied(false);

    client
      .getHealth()
      .then((data) => setHealth({ phase: 'ok', data }))
      .catch((err: unknown) =>
        setHealth({ phase: 'error', message: describeApiError(err, t).message }),
      );
    client
      .getReady()
      .then((data) => setReady({ phase: 'ok', data }))
      .catch((err: unknown) =>
        setReady({ phase: 'error', message: describeApiError(err, t).message }),
      );
    client
      .getVersion()
      .then((data) => setVersion({ phase: 'ok', data }))
      .catch((err: unknown) =>
        setVersion({ phase: 'error', message: describeApiError(err, t).message }),
      );

    try {
      setJobs(await client.listJobs(20));
    } catch (err) {
      const described = describeApiError(err, t);
      setJobs([]);
      if (described.code === 'http_403' || described.code === 'insufficient_role') {
        setJobsDenied(true);
      } else {
        setJobsError(described.message);
      }
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  return (
    <div className="stack">
      <div className="status-grid">
        <StatusCard
          testId="settings-status-health"
          label={t('status.health')}
          state={health}
          describe={(data) => data.status}
        />
        <StatusCard
          testId="settings-status-ready"
          label={t('status.ready')}
          state={ready}
          describe={(data) => `${data.status} · ${data.database}`}
        />
        <StatusCard
          testId="settings-status-version"
          label={t('status.version')}
          state={version}
          describe={(data) => `${data.name} ${data.version} · ${data.environment}`}
        />
      </div>

      <section className="stack">
        <h3>{t('settings.jobs.title')}</h3>
        {jobsDenied ? (
          <ErrorState description={t('settings.jobs.denied')} />
        ) : jobsError ? (
          <ErrorState
            description={jobsError}
            onRetry={() => void load()}
            retryLabel={t('common.retry')}
          />
        ) : jobs === null ? (
          <LoadingState label={t('gateway.loading')} />
        ) : jobs.length === 0 ? (
          <EmptyState description={t('settings.jobs.empty')} />
        ) : (
          <table className="card">
            <thead>
              <tr>
                <th>{t('settings.jobs.kind')}</th>
                <th>{t('settings.jobs.status')}</th>
                <th>{t('settings.jobs.attempts')}</th>
                <th>{t('settings.jobs.runAt')}</th>
                <th>{t('settings.jobs.lastError')}</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id}>
                  <td>{job.kind}</td>
                  <td data-testid={`job-status-${job.id}`}>
                    {t(`settings.jobs.status.${job.status}`)}
                  </td>
                  <td>
                    {job.attempts} / {job.max_attempts}
                  </td>
                  <td>{formatDateTime(job.run_at, lang)}</td>
                  <td className="muted">{job.last_error ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <p className="hint" role="status">
        {t('settings.diagnosticsNote')}
      </p>
    </div>
  );
}
