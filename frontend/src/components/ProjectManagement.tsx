import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, managementChat } from '../api/client';
import { describeApiError } from '../api/errors';
import type { ManagementState, Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { ManagementChat } from './ManagementChat';
import { ProjectPlan } from './ProjectPlan';
import { ProjectPlanTasks } from './ProjectPlanTasks';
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
  const changed = mode !== state.mode;
  const unavailable = state.blockers.some(code => !code.endsWith('_missing'));

  async function save() {
    if (!editable || !changed || pending) return;
    setPending(true);
    setError('');
    try {
      await client.saveManagement(project.id, {
        advisor_id: state.advisor_id, mode, lead_version: state.lead_version,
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

  if (!refresh) {
    const manages = project.role === 'owner' || state.lead_id === me;
    return <div className="plan-workspace" data-testid="plan-workspace">
      <div className="stack plan-column">
        <section className="panel stack" aria-label={t('management.title')}>
          <h3>{t('management.title')}</h3>
          <div>{t('management.lead')} · <strong>{label(state.lead_id)}</strong></div>
          <div>{t('management.advisor')} · <strong>{label(state.advisor_id)}</strong></div>
          <div>{t('management.limit')} · {state.effective_autonomy.toUpperCase()} · {t(`management.${state.effective_autonomy}`)}</div>
          {unavailable && <p role="status">{t('management.unavailable')}</p>}
          {(!state.advisor_id || !state.lead_id) && <p className="hint">{t('management.empty')}</p>}
          <Link className="link" to={`/projects/${project.id}/team`}>{t('management.team')}</Link>
        </section>
        <ProjectPlanTasks projectId={project.id} candidates={project.lead_candidates ?? []} />
        {manages && <ProjectPlan key={project.id} projectId={project.id} />}
      </div>
      <div className="stack chat-column">
        {manages && <ManagementChat projectId={project.id} expanded />}
        {state.advisor_id === me && state.lead_id !== me && project.role !== 'owner' &&
          <AdvisorConsultation projectId={project.id} />}
      </div>
    </div>;
  }

  return <section className="card stack" aria-label={t('management.title')}>
    {editable ? <>
      <label className="stack">
        {t('management.mode')}
        <select disabled={pending} value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
          {(['a1', 'a2', 'a3'] as const).map(value =>
            <option key={value} value={value}>{t(`management.${value}`)}</option>)}
        </select>
      </label>
      <p className="hint">{t(`management.${mode}Hint`)}</p>
    </> : <div>{t('management.mode')} · <strong>{t(`management.${state.mode}`)}</strong></div>}
    <div>{t('management.limit')} · {state.effective_autonomy.toUpperCase()} · {t(`management.${state.effective_autonomy}`)}</div>
    {editable && <div>
      <button type="button" className="button primary" disabled={!changed || pending}
        onClick={() => void save()}>{t('management.save')}</button>
      {error && <p role="alert">{error} <button type="button" className="link"
        onClick={() => void refresh()}>{t('management.reload')}</button></p>}
    </div>}
  </section>;
}

function AdvisorConsultation({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [input, setInput] = useState<import('../api/types').ConsultationInput>();
  const [response, setResponse] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    let active = true;
    async function refreshInput() {
      try {
        const next = await managementChat.consultationInput(projectId);
        if (active) setInput(next);
      } catch {
        if (active) setInput(undefined);
      }
    }
    void refreshInput();
    const timer = window.setInterval(() => void refreshInput(), 3000);
    return () => { active = false; live.current = false; window.clearInterval(timer); };
  }, [projectId]);
  if (!input) return null;
  return <section className="card stack" aria-label={t('mgplan.advisorTitle')}>
    <h3>{t('mgplan.advisorTitle')}</h3>
    <p>{t(`mgplan.state.${input.state}`)}</p>
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {JSON.stringify(input.input, null, 2)}
    </pre>
    <details>
      <summary>{t('mgplan.responseSchema')}</summary>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {JSON.stringify(input.response_schema, null, 2)}
      </pre>
    </details>
    {input.source_refs.length > 0 && <p>{t('mgplan.sources')} · {input.source_refs.join(', ')}</p>}
    <label>{t('mgplan.response')}
      <textarea rows={7} maxLength={262144} value={response} disabled={pending}
        onChange={event => setResponse(event.target.value)} />
    </label>
    {error && <p role="alert">{t('mgchat.error')}</p>}
    <button className="button primary" type="button" disabled={pending || !response.trim()}
      onClick={() => {
        if (pending || !response.trim()) return;
        setPending(true); setError(false);
        void managementChat.respondPlan(projectId, input.id, response.trim(), managementChat.key())
          .then(() => { if (live.current) { setResponse(''); setInput(undefined); } })
          .catch(() => { if (live.current) setError(true); })
          .finally(() => { if (live.current) setPending(false); });
      }}>{t('mgplan.submitResponse')}</button>
  </section>;
}
