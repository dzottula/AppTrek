import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { managementChat } from '../api/client';
import type { ManagementConsultation, PlanStage, PlanState, PlanVersion } from '../api/types';
import { useI18n } from '../i18n';
import { ProjectTaskBatch } from './ProjectTaskBatch';
import { useManagementUpdates } from '../realtime/EventStreamProvider';

export function ProjectPlan({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<PlanState>();
  const [older, setOlder] = useState<PlanVersion[]>([]);
  const [before, setBefore] = useState<number | null>();
  const [selected, setSelected] = useState<string>();
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<Record<string, string>>({});
  const [detail, setDetail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [journal, setJournal] = useState<ManagementConsultation>();
  const busy = useRef(false);
  const reads = useRef(0);
  const pollRef = useRef<() => void>(() => {});
  useManagementUpdates(projectId, () => pollRef.current());

  useEffect(() => {
    let live = true;
    async function refresh() {
      if (busy.current) return;
      const read = ++reads.current;
      try {
        const result = await managementChat.plans(projectId);
        if (live && read === reads.current && !busy.current) setState(result);
      } catch {
        if (live && read === reads.current && !busy.current) setState(undefined);
      }
    }
    pollRef.current = () => void refresh();
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { live = false; pollRef.current = () => {}; window.clearInterval(timer); };
  }, [projectId]);

  if (!state?.history.length) return null;
  const versions = [...state.history, ...older];
  const candidate = versions.find(version => version.status === 'proposed');
  const displayed = versions.find(version => version.id === selected) ?? candidate ?? state.active;
  const active = state.active;
  const stage = active?.content.stages.find(item => item.stage_id === state.current_stage_id);
  const remaining = active?.content.stages.filter(item => !state.completed[item.stage_id]) ?? [];
  const needsDetail = remaining[2]?.detail === 'outline';
  const cursor = before === undefined ? state.before : before;
  const targetStage = new URLSearchParams(location.search).get('stage');

  async function send(version: PlanVersion, action: 'decisions' | 'advance', fields: object, progressVersion: number) {
    if (busy.current || !reason.trim()) return;
    busy.current = true;
    ++reads.current;
    setPending(true);
    setError(false);
    try {
      const result = await managementChat.planCommand(projectId, version.id, action, {
        digest: version.digest, progress_version: progressVersion, reason: reason.trim(), ...fields,
      }, managementChat.key());
      setState(previous => ({ ...result, owner: previous?.owner }));
      setReason('');
      setProof({});
      setDetail('');
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function renderStage(item: PlanStage, current: boolean) {
    return <li key={item.stage_id} id={`stage-${item.stage_id}`}
      className={targetStage === item.stage_id ? 'task-tree-selected' : undefined}
      ref={node => { if (node && targetStage === item.stage_id) node.scrollIntoView?.({ block: 'nearest' }); }}>
      <strong>{item.goal}</strong>
      {current && <span> · {t('mgplan.currentStage')}</span>}
      {state?.completed[item.stage_id] && <span> · {t('mgplan.stageComplete')}</span>}
      {(current || item.detail === 'detailed' || state?.window[item.stage_id]) && <ul>
        {item.outcomes.map((outcome, index) => <li key={index}>{outcome}</li>)}
      </ul>}
      {state?.window[item.stage_id] && <p>{state.window[item.stage_id]}</p>}
    </li>;
  }

  return <section className="card stack" aria-label={t('mgplan.versions')}>
    <h3>{t('mgplan.versions')}</h3>
    {active && <div>
      <strong>{t('mgplan.active')} v{active.number}</strong>
      <p>{active.content.strategy}</p>
      <ol>{active.content.stages.map(item => renderStage(item, item.stage_id === stage?.stage_id))}</ol>
    </div>}
    {active && <div>
      {(state.stage_work ?? []).map(work => <div key={`${work.stage_id}/${work.task_id}`}>
        <Link to={`/tasks/${work.task_id}`}>#{work.number} {work.title}</Link>
        {' · '}{active.content.stages.find(item => item.stage_id === work.stage_id)?.goal}
        {work.blocked_by.length > 0 && <span> · {t('mgbatch.blockedBy')} {work.blocked_by.map(id =>
          <Link className="link" key={id} to={`/tasks/${id}`}> {id.slice(0, 8)}</Link>)}</span>}
      </div>)}
      <ProjectTaskBatch key={projectId} projectId={projectId} revisionId={active.id}
        progressVersion={state.progress_version} owner={!!state.owner} canPrepare={!!stage} />
    </div>}
    <label>{t('mgplan.versions')}
      <select value={displayed?.id ?? ''} disabled={pending} onChange={event => {
        setSelected(event.target.value); setReason(''); setProof({}); setDetail('');
      }}>
        {versions.map(version => <option key={version.id} value={version.id}>
          v{version.number} · {version.status}
        </option>)}
      </select>
    </label>
    {cursor !== null && <button className="button" type="button" disabled={pending} onClick={() => {
      void managementChat.plans(projectId, cursor).then(page => {
        setOlder(items => [...items, ...page.history]);
        setBefore(page.before);
      }).catch(() => setError(true));
    }}>{t('mgchat.older')}</button>}
    {displayed && displayed.id !== active?.id && <div>
      <strong>v{displayed.number} · {displayed.status}</strong>
      <p>{displayed.content.strategy}</p>
      <p>{displayed.content.reason}</p>
      {displayed.decision && <p>{displayed.decision.reason}</p>}
      <ol>{displayed.content.stages.map(item => renderStage(item, false))}</ol>
      <p>{t('mgplan.changes')} · +{displayed.changes.added.length} / ~{displayed.changes.changed.length} / −{displayed.changes.removed.length}</p>
    </div>}
    {displayed?.consultation_id && <details key={displayed.consultation_id} onToggle={event => {
      const id = displayed.consultation_id;
      if (event.currentTarget.open && id && journal?.id !== id) {
        void managementChat.consultation(projectId, id).then(setJournal).catch(() => setError(true));
      }
    }}>
      <summary>{t('mgplan.steps')}</summary>
      {journal && journal.id === displayed.consultation_id && <ul>{journal.steps?.map(step => <li key={step.id}>
        {step.step} · {step.actor_id?.slice(0, 8)} · {new Date(step.created_at).toLocaleString()}
        {step.usage && <> · {t('mgchat.tokens')} {step.usage.prompt_tokens ?? '—'} / {step.usage.completion_tokens ?? '—'}
          {' · '}{t('mgchat.cost')} {step.usage.cost_amount == null || step.usage.cost_unknown
            ? '—' : `${step.usage.cost_amount} ${step.usage.currency}`}</>}
      </li>)}</ul>}
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {JSON.stringify({ opinion: displayed.opinion, dispositions: displayed.dispositions }, null, 2)}
      </pre>
    </details>}
    {((displayed?.status === 'proposed') || (active && stage)) && <label>{t('mgplan.reason')}
      <textarea rows={2} maxLength={4000} value={reason} disabled={pending}
        onChange={event => setReason(event.target.value)} />
    </label>}
    {displayed?.status === 'proposed' && <div className="row">
      <button className="button primary" type="button" disabled={pending || !reason.trim()} onClick={() =>
        void send(displayed, 'decisions', { decision: 'approve' }, state.progress_version)}>{t('mgplan.approve')}</button>
      {state.owner && <>
        <button className="button" type="button" disabled={pending || !reason.trim()} onClick={() =>
          void send(displayed, 'decisions', { decision: 'reject' }, state.progress_version)}>{t('mgplan.reject')}</button>
        <button className="button" type="button" disabled={pending || !reason.trim()} onClick={() =>
          void send(displayed, 'decisions', { decision: 'request_changes' }, state.progress_version)}>{t('mgplan.requestChanges')}</button>
      </>}
    </div>}
    {active && stage && displayed?.id === active.id && <details>
      <summary>{t('mgplan.advance')}</summary>
      {stage.exit_criteria.map(criterion => <label key={criterion}>
        {criterion} · {t('mgplan.evidence')}
        <input value={proof[criterion] ?? ''} disabled={pending} onChange={event =>
          setProof(items => ({ ...items, [criterion]: event.target.value }))} />
      </label>)}
      {needsDetail && <label>{t('mgplan.nextDetail')}
        <textarea value={detail} maxLength={4000} disabled={pending} onChange={event => setDetail(event.target.value)} />
      </label>}
      <button className="button primary" type="button"
        disabled={pending || !reason.trim() || stage.exit_criteria.some(criterion => !proof[criterion]?.trim())
          || (needsDetail && !detail.trim())}
        onClick={() => void send(active, 'advance', { stage_id: stage.stage_id, evidence: proof,
          next_detail: needsDetail ? detail.trim() : null }, state.progress_version)}>{t('mgplan.advance')}</button>
    </details>}
    {error && <p role="alert">{t('mgchat.error')}</p>}
  </section>;
}
