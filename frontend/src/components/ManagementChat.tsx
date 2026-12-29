import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, managementChat } from '../api/client';
import type { ManagementChannel } from '../api/types';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useManagementUpdates } from '../realtime/EventStreamProvider';

const statusKeys = {
  queued: 'mgchat.queued', running: 'mgchat.running', completed: 'mgchat.completed',
  blocked: 'mgchat.blocked', waiting_for_lead: 'mgchat.waiting',
} as const;

export function ManagementChat({ projectId, expanded = false }: { projectId: string; expanded?: boolean }) {
  const { t } = useI18n();
  const me = useAuth().session?.participant.id;
  const [shown, show] = useState(expanded);
  const [data, setData] = useState<ManagementChannel>();
  const [older, setOlder] = useState<ManagementChannel['messages']>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [draft, setDraft] = useState('');
  const [planRequest, setPlanRequest] = useState('');
  const [planResponse, setPlanResponse] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const reads = useRef(0);
  const pollRef = useRef<() => void>(() => {});
  const request = useRef<{ fingerprint: string; key: string }>();
  const busy = useRef(false);

  const refresh = useCallback(async (epoch: number) => {
    const read = ++reads.current;
    const current = () => generation.current === epoch && reads.current === read;
    try {
      let next = await managementChat.read(projectId);
      if (current() && next.active && !next.id) {
        await managementChat.open(projectId);
        next = await managementChat.read(projectId);
      }
      if (current()) setData(next);
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setData(undefined);
        setOlder([]);
        setCursor(undefined);
        setDraft('');
      }
      setError(true);
    }
  }, [projectId]);
  useManagementUpdates(projectId, () => pollRef.current());

  useEffect(() => {
    if (!shown) return;
    const epoch = ++generation.current;
    let reading = false;
    async function poll() {
      if (reading || busy.current) return;
      reading = true;
      try { await refresh(epoch); } finally { reading = false; }
    }
    pollRef.current = () => void poll();
    void poll();
    const timer = window.setInterval(() => void poll(), 2500);
    return () => { ++generation.current; pollRef.current = () => {}; window.clearInterval(timer); };
  }, [shown, refresh]);

  async function perform(action: () => Promise<unknown>) {
    if (busy.current) return;
    busy.current = true;
    ++reads.current;
    setPending(true);
    setError(false);
    const epoch = generation.current;
    try {
      await action();
      await refresh(epoch);
    } catch {
      if (generation.current === epoch) setError(true);
      await refresh(epoch);
    } finally {
      busy.current = false;
      if (generation.current === epoch) setPending(false);
    }
  }

  const turn = data?.turn;
  const active = turn && ['queued', 'running', 'waiting_for_lead'].includes(turn.status);
  const canReply = data?.is_lead && turn?.status === 'waiting_for_lead';
  const consultation = data?.consultation;
  const consultationActive = consultation && !['proposed', 'blocked', 'cancelled'].includes(consultation.state);
  const canAnswerConsultation = !!consultation && consultation.expected_actor_id === me && data?.active
    && !['proposed', 'blocked', 'cancelled'].includes(consultation.state);
  const send = (intent: 'note' | 'request_reply' | 'reply') => {
    if (!data || !draft.trim()) return;
    const body = { body: draft.trim(), intent, lead_version: data.lead_version,
      run_id: intent === 'reply' ? turn?.id : null };
    const fingerprint = JSON.stringify(body);
    void perform(async () => {
      if (request.current?.fingerprint !== fingerprint) {
        request.current = { fingerprint, key: managementChat.key() };
      }
      await managementChat.send(projectId, body, request.current.key);
      request.current = undefined;
      setDraft('');
    });
  };
  const page = cursor === undefined ? data?.before : cursor;

  return <section className={expanded ? 'panel stack chat-workspace' : 'stack'} aria-label={t('mgchat.title')}>
    {!expanded && <button className="button" type="button" aria-expanded={shown} disabled={pending}
      onClick={() => { show(!shown); setError(false); if (shown) { setData(undefined); setOlder([]); setCursor(undefined); } }}>
      {t('mgchat.title')}
    </button>}
    {expanded && <h3>{t('mgchat.title')}</h3>}
    {shown && <>
      {error && <p role="alert">{t('mgchat.error')}</p>}
      {data && <>
        {page != null && <button className="button" type="button" disabled={pending} onClick={() =>
          void perform(async () => {
            const previous = await managementChat.read(projectId, page);
            setOlder(items => [...previous.messages, ...items]);
            setCursor(previous.before);
          })}>{t('mgchat.older')}</button>}
        <div className="chat-scroll" style={expanded ? undefined : { maxHeight: '24rem', overflowY: 'auto' }}>
          {[...new Map([...older, ...data.messages].map(m => [m.id, m])).values()].map(message =>
            <article key={message.id} className="item">
              <strong>{message.author_name ?? message.author_participant_id.slice(0, 8)}</strong>
              <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{message.body}</p>
            </article>)}
        </div>
        {turn && <div>
          <p role="status">{t(statusKeys[turn.status])}{turn.reason && ` · ${turn.reason}`}</p>
          {turn.usage && <p className="muted">
            {t('mgchat.tokens')} {turn.usage.prompt_tokens ?? '—'} / {turn.usage.completion_tokens ?? '—'}
            {' · '}{t('mgchat.cost')} {turn.usage.cost_unknown || turn.usage.cost_amount == null
              ? '—' : `${turn.usage.cost_amount} ${turn.usage.currency}`}
          </p>}
          {data.owner && (active || turn.can_resume) && <button className="button" type="button"
            disabled={pending} onClick={() => void perform(() =>
              managementChat.control(projectId, turn.id, active ? 'stop' : 'resume', turn.generation))}>
            {t(active ? 'mgchat.stop' : 'mgchat.resume')}
          </button>}
        </div>}
        {consultation && <section className="item stack" aria-label={t('mgplan.title')}>
          <strong>{t('mgplan.title')} · {t(`mgplan.state.${consultation.state}`)}</strong>
          {consultation.error && <p role="alert">{consultation.error}</p>}
          {consultation.opinion != null && <p>{t('mgplan.opinionReady')}</p>}
          {!!consultation.steps?.length && <details>
            <summary>{t('mgplan.steps')}</summary>
            <ul>{consultation.steps.map(step => <li key={step.id}>
              {step.step} · {step.actor_id?.slice(0, 8)} · {new Date(step.created_at).toLocaleString()}
              {step.usage && <> · {t('mgchat.tokens')} {step.usage.prompt_tokens ?? '—'} / {step.usage.completion_tokens ?? '—'}
                {' · '}{t('mgchat.cost')} {step.usage.cost_amount == null || step.usage.cost_unknown
                  ? '—' : `${step.usage.cost_amount} ${step.usage.currency}`}</>}
            </li>)}</ul>
          </details>}
          {consultation.proposal != null && <>
            <p>{t('mgplan.proposalReady')} · SHA-256 {consultation.proposal_hash}</p>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {JSON.stringify(consultation.proposal, null, 2)}
            </pre>
          </>}
          {data.owner && consultationActive && <button type="button" className="button"
            disabled={pending} onClick={() => void perform(() =>
              managementChat.cancelPlan(projectId, consultation.id, managementChat.key()))}>
            {t('mgplan.cancel')}
          </button>}
          {canAnswerConsultation && <>
            <details>
              <summary>{t('mgplan.responseSchema')}</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {JSON.stringify(consultation.response_schema, null, 2)}
              </pre>
            </details>
            <label>{t('mgplan.response')}
              <textarea rows={7} maxLength={262144} value={planResponse} disabled={pending}
                onChange={event => setPlanResponse(event.target.value)} />
            </label>
            <button type="button" className="button primary" disabled={pending || !planResponse.trim()}
              onClick={() => void perform(async () => {
                await managementChat.respondPlan(projectId, consultation.id, planResponse.trim(), managementChat.key());
                setPlanResponse('');
              })}>{t('mgplan.submitResponse')}</button>
          </>}
        </section>}
        {data.owner && data.active && !consultationActive && <section className="item stack">
          <strong>{t('mgplan.prepare')}</strong>
          <textarea aria-label={t('mgplan.request')} rows={3} maxLength={30000} value={planRequest}
            disabled={pending} onChange={event => setPlanRequest(event.target.value)} />
          <button type="button" className="button primary" disabled={pending || !planRequest.trim() || !data.lead_id}
            onClick={() => void perform(async () => {
              await managementChat.preparePlan(projectId, { request: planRequest.trim(), lead_version: data.lead_version,
                base_revision_id: data.base_revision_id, progress_version: data.progress_version }, managementChat.key());
              setPlanRequest('');
            })}>{t('mgplan.prepare')}</button>
        </section>}
        {data.active && <div className="stack">
          <textarea aria-label={t('mgchat.message')} rows={3} maxLength={30000} value={draft}
            disabled={pending} onChange={event => setDraft(event.target.value)} />
          <div className="row">
            <button type="button" className="button" disabled={pending || !draft.trim()}
              onClick={() => send('note')}>{t('mgchat.note')}</button>
            {data.owner && !canReply && <button type="button" className="button primary"
              disabled={pending || !!active || !draft.trim() || !data.lead_id || data.lead_id === me}
              onClick={() => send('request_reply')}>{t('mgchat.ask')}</button>}
            {canReply && <button type="button" className="button primary" disabled={pending || !draft.trim()}
              onClick={() => send('reply')}>{t('mgchat.reply')}</button>}
          </div>
        </div>}
      </>}
    </>}
  </section>;
}
