import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { ProjectActivity as Activity } from '../api/types';
import { formatDate } from '../app/dates';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import { useManagementUpdates } from '../realtime/EventStreamProvider';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n, type TranslationKey } from '../i18n';
import { EmptyState, LoadingState } from '../shared/ui';

const results = new Set(['submitted', 'review_started', 'reviewed', 'accepted']);
const planning = new Set(['direction_created', 'task_created', 'decomposed', 'structure_changed', 'plan_approved']);
const important = new Set(['blocked', 'changes_requested', 'accepted', 'plan_approved']);

export function ProjectActivity({ projectId, filter, limit = 60 }: {
  projectId: string; filter?: TranslationKey; limit?: number;
}) {
  const client = useApiClient();
  const { t, lang } = useI18n();
  const [events, setEvents] = useState<Activity[]>();
  const [error, setError] = useState('');
  const { enter, isLive } = useScopeGuard();

  async function load() {
    const attempt = enter(projectId);
    try {
      const result = await client.getProjectActivity(projectId);
      if (isLive(projectId, attempt)) {
        setEvents(result.events);
        setError('');
      }
    } catch (error) {
      if (isLive(projectId, attempt)) setError(describeApiError(error, t).message);
    }
  }

  useEffect(() => {
    void load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [projectId, client]);
  useEventReload(() => void load(), event => event.project_id === projectId && (
    /^(task|direction|assignment)\./.test(event.type)
  ));
  useManagementUpdates(projectId, () => void load());
  useEffect(() => {
    const timer = window.setInterval(() => void load(), 30000);
    return () => window.clearInterval(timer);
  }, [projectId, client]);

  const kinds = filter === 'po.pulseFilterResults' ? results
    : filter === 'po.pulseFilterProposals' ? planning
      : filter === 'po.pulseFilterImportant' ? important : undefined;
  const visible = events?.filter(item => !kinds || kinds.has(item.kind)).slice(0, limit);
  return <>
    {error && <p role="alert">{error}</p>}
    {!events && !error && <LoadingState label={t('common.loading')} />}
    {visible?.length === 0 && <EmptyState description={t('structure.activityEmpty')} />}
    {!!visible?.length && <ul className="event-list">
      {visible.map(item => {
        const label = t(`structure.event.${item.kind}` as TranslationKey);
        const url = item.task_id ? `/tasks/${item.task_id}` : item.direction_id
          ? `/projects/${projectId}/board?view=tree&direction=${item.direction_id}`
          : item.kind === 'plan_approved' ? `/projects/${projectId}/plan` : undefined;
        return <li key={item.id} className="event-item">
          <div className="event-head">{url ? <Link className="link" to={url}>{label}</Link> : <strong>{label}</strong>}</div>
          <div className="muted">{item.actor ?? t('structure.actorUnknown')} · {formatDate(item.at, lang)}</div>
        </li>;
      })}
    </ul>}
  </>;
}
