import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { ProjectManagement } from '../components/ProjectManagement';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { EmptyState, ErrorState, LoadingState } from '../shared/ui';

/**
 * Вкладка «План» (PRJ-01.2): существующий управленческий функционал —
 * план, версии, консультации, управленческий чат — перенесён из обзора
 * без изменения контрактов и истории.
 */
export function ProjectPlanTab() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();

  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const { enter, isLive } = useScopeGuard();
  const scope = `project-plan:${id ?? ''}`;

  useEffect(() => {
    setProject(null);
    setError(null);
    setLoading(true);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'load');
    setLoading(true);
    setError(null);
    try {
      const loaded = await client.getProject(id);
      if (!isLive(scope, attempt, 'load')) {
        return;
      }
      setProject(loaded);
    } catch (err) {
      if (!isLive(scope, attempt, 'load')) {
        return;
      }
      setProject(null);
      setError(describeApiError(err, t).message);
    } finally {
      if (isLive(scope, attempt, 'load')) {
        setLoading(false);
      }
    }
  }, [client, id, t, enter, isLive, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'management');
    void client
      .getProject(id)
      .then((updated) => {
        if (isLive(scope, attempt, 'management')) setProject(updated);
      })
      .catch((err) => {
        if (!isLive(scope, attempt, 'management')) return;
        setProject(null);
        setError(describeApiError(err, t).message);
      });
  }, (event) => event.project_id === id && event.type === 'project.management_changed');

  return (
    <div className="stack" data-testid="project-plan-tab">
      <div className="row-head">
        <div>
          <h2>{t('ptab.planTitle')}</h2>
          <p className="muted">{t('ptab.planSubtitle')}</p>
        </div>
      </div>

      {loading && !project && !error ? (
        <LoadingState label={t('common.loading')} />
      ) : null}

      {!loading && !project ? (
        <ErrorState
          description={error ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      ) : null}

      {project ? (
        project.management ? (
          <ProjectManagement project={project} />
        ) : (
          <EmptyState description={t('po.planNotConnected')} />
        )
      ) : null}
    </div>
  );
}
