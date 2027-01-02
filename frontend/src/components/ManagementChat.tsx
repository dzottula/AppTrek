import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, managementChat } from '../api/client';
import { apiReasonCode, describeApiError } from '../api/errors';
import type { Colleague, ManagementChannel } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useManagementUpdates } from '../realtime/EventStreamProvider';
import { AppTrekChat, chatErrorText, chatStrings, useChatAttachments } from '../shared/chat';
import { buildManagementChatModel } from './managementChatModel';

/**
 * Управленческий чат «Плана работ» (UX-CHAT-02, этап B): контроллер владеет
 * данными (поллинг, идемпотентность, пагинация, права), а лента, ход, ошибка
 * и композер рендерятся универсальным AppTrekChat через чистый адаптер
 * buildManagementChatModel. Блоки консультации и подготовки плана — не часть
 * чата и остаются прежними формами.
 */
export function ManagementChat({ projectId, expanded = false }: { projectId: string; expanded?: boolean }) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const me = useAuth().session?.participant.id;
  const [shown, show] = useState(expanded);
  const [data, setData] = useState<ManagementChannel>();
  const [older, setOlder] = useState<ManagementChannel['messages']>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [draft, setDraft] = useState('');
  const [colleagues, setColleagues] = useState<Colleague[]>([]);
  const [planRequest, setPlanRequest] = useState('');
  const [planResponse, setPlanResponse] = useState('');
  const [pending, setPending] = useState(false);
  // Этап E2: две независимые ошибки — чтение канала (fallback-чат) и действие.
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState('');
  // Вложения (этап E2): общий хук shared/chat, как в StrategyChat.
  const attachments = useChatAttachments({ projectId, client });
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
      setLoadError(true);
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

  // Портрет лида один во всех представлениях (UX-01.1): каталог коллег —
  // единственный источник `portrait_path`. Ошибка каталога чат не ломает:
  // адаптер остаётся без портрета (как в StrategyChat).
  useEffect(() => {
    let alive = true;
    client.listColleagues()
      .then((list) => { if (alive) setColleagues(list); })
      .catch(() => { if (alive) setColleagues([]); });
    return () => { alive = false; };
  }, [client, projectId]);

  async function perform(action: () => Promise<unknown>) {
    if (busy.current) return;
    busy.current = true;
    ++reads.current;
    setPending(true);
    setActionError('');
    const epoch = generation.current;
    try {
      await action();
      await refresh(epoch);
    } catch (err) {
      if (generation.current === epoch) {
        setActionError(chatErrorText(chatStrings(lang), apiReasonCode(err), describeApiError(err, t).message));
      }
      await refresh(epoch);
    } finally {
      busy.current = false;
      if (generation.current === epoch) setPending(false);
    }
  }

  const turn = data?.turn;
  const consultation = data?.consultation;
  const consultationActive = consultation && !['proposed', 'blocked', 'cancelled'].includes(consultation.state);
  const canAnswerConsultation = !!consultation && consultation.expected_actor_id === me && data?.active
    && !['proposed', 'blocked', 'cancelled'].includes(consultation.state);
  const send = (intent: 'note' | 'request_reply' | 'reply') => {
    // Сообщение может состоять только из вложений; загрузка/ошибка блокируют.
    if (!data || attachments.uploading || attachments.failed) return;
    if (draft.trim() === '' && attachments.readyIds.length === 0) return;
    // attachment_ids уходит только при непустом списке (этап E2).
    const body = {
      body: draft.trim(), intent, lead_version: data.lead_version,
      run_id: intent === 'reply' ? turn?.id : null,
      ...(attachments.readyIds.length > 0 ? { attachment_ids: attachments.readyIds } : {}),
    };
    const fingerprint = JSON.stringify(body);
    void perform(async () => {
      if (request.current?.fingerprint !== fingerprint) {
        request.current = { fingerprint, key: managementChat.key() };
      }
      await managementChat.send(projectId, body, request.current.key);
      request.current = undefined;
      setDraft('');
      attachments.clear();
    });
  };
  const page = cursor === undefined ? data?.before : cursor;
  const timeline = [...new Map([...older, ...(data?.messages ?? [])].map(m => [m.id, m])).values()];
  const title = t('mgchat.title');
  const model = data ? buildManagementChatModel({
    channel: data,
    messages: timeline,
    colleagues,
    me,
    lang,
    t,
    draft,
    onDraftChange: setDraft,
    onSend: send,
    pending,
    actionError,
    drafts: attachments.drafts,
    onFiles: attachments.addFiles,
    hasOlder: page != null,
    loadingOlder: pending,
    onLoadOlder: () => {
      if (page == null) return;
      void perform(async () => {
        const previous = await managementChat.read(projectId, page);
        setOlder(items => [...previous.messages, ...items]);
        setCursor(previous.before);
      });
    },
    onControl: (current, action) => void perform(() =>
      managementChat.control(projectId, current.id, action, current.generation)),
    onRetry: () => void pollRef.current(),
    title,
  }) : undefined;

  return <section className={expanded ? 'panel stack chat-workspace' : 'stack'} aria-label={title}>
    {!expanded && <button className="button" type="button" aria-expanded={shown} disabled={pending}
      onClick={() => { show(!shown); setActionError(''); if (shown) { setData(undefined); setOlder([]); setCursor(undefined); } }}>
      {title}
    </button>}
    {expanded && <h3>{title}</h3>}
    {shown && <>
      {data && model ? <AppTrekChat model={model} mode="full" showTitle={false}
        testId="management-chat" ariaLabel={title} />
        : !data && loadError ? <AppTrekChat
          model={{ participants: [], messages: [], loadError: true, error: t('mgchat.error'),
            onRetry: () => void pollRef.current() }}
          testId="management-chat" showTitle={false} ariaLabel={title} />
        : null}
      {data && <>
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
      </>}
    </>}
  </section>;
}
