import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { StrategyChat } from '../components/StrategyChat';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { EmptyState, ErrorState, LoadingState } from '../shared/ui';

/**
 * Вкладка «Стратегия» (PRJ-01.4): постоянная стратегическая сессия владельца
 * с назначенными менеджером проекта и техническим советником. Отдельная от
 * плана работ история; участники берутся из подсистемы команды проекта.
 */
export function ProjectStrategy() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const { enter, isLive } = useScopeGuard();
  const scope = `project-strategy:${id ?? ''}`;

  useEffect(() => {
    setProject(null);
    setError(null);
    setLoading(true);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) return;
    const attempt = enter(scope, 'load');
    setLoading(true);
    setError(null);
    try {
      const loaded = await client.getProject(id);
      if (!isLive(scope, attempt, 'load')) return;
      setProject(loaded);
    } catch (err) {
      if (!isLive(scope, attempt, 'load')) return;
      setProject(null);
      setError(describeApiError(err, t).message);
    } finally {
      if (isLive(scope, attempt, 'load')) setLoading(false);
    }
  }, [client, id, t, enter, isLive, scope]);

  useEffect(() => { void load(); }, [load]);

  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'management');
    void client.getProject(id).then((updated) => {
      if (isLive(scope, attempt, 'management')) setProject(updated);
    }).catch(() => {
      /* keep the last loaded project on background refresh errors */
    });
  }, (event) => event.project_id === id
    && (event.type === 'project.management_changed' || event.type === 'management.channel_changed'));

  return (
    <div className="stack" data-testid="project-strategy-tab">
      <div className="row-head">
        <div>
          <h2>{t('ptab.strategyTitle')}</h2>
          <p className="muted">{t('ptab.strategySubtitle')}</p>
        </div>
      </div>

      {loading && !project && !error ? <LoadingState label={t('common.loading')} /> : null}

      {!loading && !project ? (
        <ErrorState
          description={error ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      ) : null}

      {project ? (
        project.management ? (
          <StrategyChat key={project.id} project={project} />
        ) : (
          <EmptyState description={t('strategy.noAccess')} />
        )
      ) : null}
    </div>
  );
}
