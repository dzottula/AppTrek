import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import type { ManagementState, Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { ManagementChat } from './ManagementChat';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';

type Props = { project: Project; refresh?: () => Promise<void> };

export function ProjectManagement({ project, refresh }: Props) {
  const state = project.management;
  if (!state) return null;
  const key = [project.id, state.lead_version, state.advisor_version, state.policy_version].join('/');
  return <Roles key={key} project={project} state={state} refresh={refresh} />;
}

function Roles({ project, state, refresh }: Props & { state: ManagementState }) {
  const { t } = useI18n();
  const client = useApiClient();
  const me = useAuth().session?.participant.id;
  const [advisor, setAdvisor] = useState(state.advisor_id ?? '');
  const [mode, setMode] = useState(state.mode);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const candidates = project.lead_candidates ?? [];
  const label = (id: string | null) => id
    ? candidates.find(c => c.id === id)?.name ?? id.slice(0, 8)
    : t('management.none');
  const editable = refresh && state.can_configure && project.role === 'owner' && !project.archived;
  const changed = advisor !== (state.advisor_id ?? '') || mode !== state.mode;
  const unavailable = state.blockers.some(code => !code.endsWith('_missing'));

  async function save() {
    if (!editable || !changed || pending) return;
    setPending(true);
    setError('');
    try {
      await client.saveManagement(project.id, {
        advisor_id: advisor || null, mode, lead_version: state.lead_version,
        advisor_version: state.advisor_version, policy_version: state.policy_version,
      });
      if (live.current) await refresh();
    } catch (err) {
      if (live.current) setError(err instanceof ApiError && err.reason_code === 'stale_management_settings'
        ? t('management.conflict') : describeApiError(err, t).message);
    } finally {
      if (live.current) setPending(false);
    }
  }

  return <section className={refresh ? 'card stack' : 'stack'} aria-label={t('management.title')}>
    {refresh && <h2>{t('management.title')}</h2>}
    <div>{t('management.lead')} · <strong>{label(state.lead_id)}</strong></div>
    {editable ? <>
      <label className="stack">
        {t('management.advisor')}
        <select disabled={pending} value={advisor} onChange={e => setAdvisor(e.target.value)}>
          <option value="">{t('management.none')}</option>
          {candidates.filter(c => c.id !== state.lead_id).map(c =>
            <option key={c.id} value={c.id} disabled={!c.eligible}>{c.name} @{c.handle}</option>)}
        </select>
      </label>
      <p className="hint">{t('management.hint')}</p>
      <label className="stack">
        {t('management.mode')}
        <select disabled={pending} value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
          {(['a1', 'a2', 'a3'] as const).map(value =>
            <option key={value} value={value}>{t(`management.${value}`)}</option>)}
        </select>
      </label>
      <p className="hint">{t(`management.${mode}Hint`)}</p>
    </> : <div>{t('management.advisor')} · <strong>{label(state.advisor_id)}</strong></div>}
    <div>{t('management.limit')} · {state.effective_autonomy.toUpperCase()} · {t(`management.${state.effective_autonomy}`)}</div>
    {unavailable && <p role="status">{t('management.unavailable')}</p>}
    {(!state.advisor_id || !state.lead_id) && <p className="hint">{t('management.empty')}</p>}
    {editable && <div>
      <button type="button" className="button primary" disabled={!changed || pending}
        onClick={() => void save()}>{t('management.save')}</button>
      {error && <p role="alert">{error} <button type="button" className="link"
        onClick={() => void refresh()}>{t('management.reload')}</button></p>}
    </div>}
    {!refresh && <>
      {(project.role === 'owner' || state.lead_id === me) &&
        <ManagementChat key={project.id} projectId={project.id} />}
      <p className="muted">{t('management.plan')}</p>
      <Link className="link" to={`/projects/${project.id}/team`}>{t('management.team')}</Link>
    </>}
  </section>;
}
