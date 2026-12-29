import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, managementChat } from '../api/client';
import { describeApiError, describeReason } from '../api/errors';
import type { Project, StrategyChannel, StrategyTarget, StrategyTurn } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useManagementUpdates } from '../realtime/EventStreamProvider';
import { Avatar, cx } from '../shared/ui';

const ROLE_KEYS: Record<string, TranslationKey> = {
  owner: 'strategy.role.owner',
  lead: 'strategy.role.lead',
  advisor: 'strategy.role.advisor',
  member: 'strategy.role.member',
};

const TARGET_KEYS: Record<StrategyTarget, TranslationKey> = {
  lead: 'strategy.role.lead',
  advisor: 'strategy.role.advisor',
};

const STATUS_KEYS: Record<StrategyTurn['status'], TranslationKey> = {
  queued: 'strategy.status.queued',
  running: 'strategy.status.running',
  completed: 'strategy.status.completed',
  blocked: 'strategy.status.blocked',
  waiting_for_lead: 'strategy.status.waiting',
};

type SendTarget = StrategyTarget | 'all';

const ACTIVE_STATUSES: StrategyTurn['status'][] = ['queued', 'running', 'waiting_for_lead'];

/**
 * Стратегическая сессия проекта (PRJ-01.4): постоянный чат владельца с
 * назначенными менеджером проекта и техническим советником. История хранится
 * на сервере в отдельном обсуждении kind='strategy', не смешиваясь с планом.
 */
export function StrategyChat({ project }: { project: Project }) {
  const { t } = useI18n();
  const client = useApiClient();
  const me = useAuth().session?.participant.id;
  const projectId = project.id;
  const [data, setData] = useState<StrategyChannel>();
  const [older, setOlder] = useState<StrategyChannel['messages']>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<SendTarget>('all');
  const [picked, setPicked] = useState(false);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState('');
  const generation = useRef(0);
  const reads = useRef(0);
  const busy = useRef(false);
  const pollRef = useRef<() => void>(() => {});
  const request = useRef<{ fingerprint: string; key: string }>();
  const scrollRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async (epoch: number) => {
    const read = ++reads.current;
    const current = () => generation.current === epoch && reads.current === read;
    try {
      const next = await client.getStrategyChannel(projectId);
      if (current()) {
        setData(next);
        setLoadError(false);
      }
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setData(undefined);
        setOlder([]);
        setCursor(undefined);
      }
      setLoadError(true);
    }
  }, [client, projectId]);

  useManagementUpdates(projectId, () => pollRef.current());

  useEffect(() => {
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
  }, [refresh]);

  useEffect(() => {
    if (!data || picked) return;
    const { lead, advisor } = data.participants;
    if (lead.available && advisor.available) setTarget('all');
    else if (lead.available) setTarget('lead');
    else if (advisor.available) setTarget('advisor');
  }, [data, picked]);

  const messageCount = data?.messages.length ?? 0;
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messageCount]);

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
      if (generation.current === epoch) setActionError(describeApiError(err, t).message);
      await refresh(epoch);
    } finally {
      busy.current = false;
      if (generation.current === epoch) setPending(false);
    }
  }

  const lead = data?.participants.lead;
  const advisor = data?.participants.advisor;
  const targetReady = target === 'all'
    ? !!lead?.available && !!advisor?.available
    : target === 'lead' ? !!lead?.available : !!advisor?.available;
  const active = !!data?.turns.some(turn => ACTIVE_STATUSES.includes(turn.status));
  const canSend = !!data && data.owner && data.active && !pending && !!draft.trim()
    && targetReady && !active;

  const send = () => {
    if (!data || !canSend) return;
    const body = {
      body: draft.trim(), target,
      lead_version: data.lead_version, advisor_version: data.advisor_version,
    };
    const fingerprint = JSON.stringify(body);
    void perform(async () => {
      if (request.current?.fingerprint !== fingerprint) {
        request.current = { fingerprint, key: managementChat.key() };
      }
      await client.sendStrategyMessage(projectId, body, request.current.key);
      request.current = undefined;
      setDraft('');
    });
  };

  const page = cursor === undefined ? data?.before : cursor;
  const timeline = [...new Map([...older, ...(data?.messages ?? [])].map(item => [item.id, item])).values()];

  return <section className="panel strategy-chat" aria-label={t('strategy.title')} data-testid="strategy-chat">
    <div className="strategy-head">
      <div>
        <h3>{t('strategy.title')}</h3>
        <p className="muted">{t('strategy.subtitle')}</p>
      </div>
      <div className="strategy-participants">
        {(['lead', 'advisor'] as const).map(role => {
          const person = data?.participants[role];
          const name = person?.name ?? t('strategy.notAssigned');
          return <div key={role} className={cx('strategy-participant', person?.available === false && 'unavailable')}
            data-testid={`strategy-participant-${role}`}>
            <Avatar name={name} size={30} />
            <div>
              <span className="strategy-role">{t(TARGET_KEYS[role])}</span>
              <strong>{name}</strong>
            </div>
          </div>;
        })}
      </div>
    </div>

    {loadError && !data && <p role="alert">{t('strategy.loadError')}</p>}

    {data && <>
      {!data.participants.lead.participant_id && <p className="hint" role="note" data-testid="strategy-lead-missing">
        {t('strategy.leadMissing')}
      </p>}
      {!data.participants.advisor.participant_id && <p className="hint" role="note" data-testid="strategy-advisor-missing">
        {t('strategy.advisorMissing')}
      </p>}
      {data.participants.lead.participant_id && data.participants.lead.reason === 'human_participant' &&
        <p className="hint" role="note">{t('strategy.humanLead')}</p>}
      {data.participants.advisor.participant_id && data.participants.advisor.reason === 'human_participant' &&
        <p className="hint" role="note">{t('strategy.humanAdvisor')}</p>}

      <div className="strategy-messages chat-scroll" ref={scrollRef} data-testid="strategy-messages">
        {page != null && <button className="button" type="button" disabled={pending} onClick={() =>
          void perform(async () => {
            const previous = await client.getStrategyChannel(projectId, page);
            setOlder(items => [...previous.messages, ...items]);
            setCursor(previous.before);
          })}>{t('mgchat.older')}</button>}
        {timeline.length === 0 && <p className="muted strategy-empty">{t('strategy.empty')}</p>}
        {timeline.map(message => {
          const mine = message.author_participant_id === me;
          const name = message.author_name ?? t(ROLE_KEYS[message.author_role] ?? 'strategy.role.member');
          return <article key={message.id} className={cx('strategy-message', mine && 'mine')}
            data-role={message.author_role}>
            <Avatar name={name} size={30} />
            <div className="strategy-bubble">
              <div className="strategy-meta">
                <strong>{name}</strong>
                <span className="chip">{t(ROLE_KEYS[message.author_role] ?? 'strategy.role.member')}</span>
                {message.created_at && <time className="muted" dateTime={message.created_at}>
                  {new Date(message.created_at).toLocaleString()}
                </time>}
              </div>
              <p>{message.body}</p>
            </div>
          </article>;
        })}
      </div>

      {data.turns.length > 0 && <div className="strategy-turns" data-testid="strategy-turns">
        {data.turns.map(turn => {
          const running = ACTIVE_STATUSES.includes(turn.status);
          return <div key={turn.id} className="strategy-turn">
            <span role="status" className="muted">
              {t(TARGET_KEYS[turn.target])} · {t(STATUS_KEYS[turn.status])}
              {turn.reason && ` · ${describeReason(turn.reason, t)}`}
            </span>
            {turn.usage && <span className="muted">
              {' · '}{t('mgchat.tokens')} {turn.usage.prompt_tokens ?? '—'} / {turn.usage.completion_tokens ?? '—'}
              {' · '}{t('mgchat.cost')} {turn.usage.cost_unknown || turn.usage.cost_amount == null
                ? '—' : `${turn.usage.cost_amount} ${turn.usage.currency}`}
            </span>}
            {data.owner && (running || turn.can_resume) && <button className="button" type="button"
              disabled={pending} onClick={() => void perform(() =>
                client.controlStrategyTurn(projectId, turn.id, running ? 'stop' : 'resume', turn.generation))}>
              {t(running ? 'mgchat.stop' : 'mgchat.resume')}
            </button>}
          </div>;
        })}
      </div>}

      {actionError && <p role="alert">{actionError}</p>}

      {data.owner && data.active ? <div className="strategy-compose">
        <div className="strategy-targets" role="group" aria-label={t('strategy.addressee')}>
          {([['lead', lead], ['advisor', advisor], ['all', null]] as const).map(([value]) => {
            const available = value === 'all'
              ? !!lead?.available && !!advisor?.available
              : !!data.participants[value as StrategyTarget].available;
            const label = value === 'all'
              ? t('strategy.toAll')
              : `${t(TARGET_KEYS[value as StrategyTarget])} · ${(value === 'lead' ? lead?.name : advisor?.name)
                ?? t('strategy.notAssigned')}`;
            return <button key={value} type="button" className={cx('button', target === value && 'active')}
              aria-pressed={target === value} disabled={pending || !available || data.turns.some(turn =>
                ACTIVE_STATUSES.includes(turn.status))}
              onClick={() => { setPicked(true); setTarget(value); }}>{label}</button>;
          })}
        </div>
        <textarea aria-label={t('strategy.message')} rows={3} maxLength={30000} value={draft}
          disabled={pending} placeholder={t('strategy.placeholder')}
          onChange={event => setDraft(event.target.value)} />
        <div className="row between wrap">
          <span className="hint">{t('strategy.hint')}</span>
          <button type="button" className="button primary" disabled={!canSend} onClick={send}>
            {t('strategy.send')}
          </button>
        </div>
      </div> : data.active ? <p className="hint">{t('strategy.ownerOnly')}</p>
        : <p className="hint">{t('strategy.inactive')}</p>}
    </>}
  </section>;
}
