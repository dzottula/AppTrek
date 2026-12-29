import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import { ProjectActivity } from '../components/ProjectActivity';
import type { Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Avatar,
  ErrorState,
  LoadingState,
  Panel,
  Tabs,
} from '../shared/ui';

const FILTERS: TranslationKey[] = [
  'po.pulseFilterAll',
  'po.pulseFilterProposals',
  'po.pulseFilterResults',
  'po.pulseFilterImportant',
];

export function ProjectPulse() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();

  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState(FILTERS[0]);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    setError(null);
    try {
      setProject(await client.getProject(id));
    } catch (err) {
      setProject(null);
      setError(describeApiError(err, t).message);
    } finally {
      setLoading(false);
    }
  }, [client, id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack">
      <div className="row-head">
        <div className="row">
          {project ? <Avatar name={project.name} size={38} /> : null}
          <div>
            <h1>{project?.name ?? t('nav.pulse')}</h1>
            <p className="muted">{t('pp.subtitle')}</p>
          </div>
        </div>
      </div>

      {error ? (
        <ErrorState
          description={error}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {loading && !error ? <LoadingState label={t('common.loading')} /> : null}

      <Tabs
        tabs={FILTERS.map((key) => ({ id: key, label: t(key) }))}
        active={filter}
        onChange={(id) => setFilter(id as TranslationKey)}
        ariaLabel={t('po.pulseTitle')}
      />

      <Panel title={t('nav.pulse')}>
        {id && <ProjectActivity key={id} projectId={id} filter={filter} />}
      </Panel>
    </div>
  );
}
