import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import type { Colleague, SecretaryChannel, SecretaryMessage } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useSecretaryUpdates } from '../realtime/EventStreamProvider';
import { AppTrekChat } from '../shared/chat';
import {
  buildSecretaryChatModel,
  SECRETARY_ACTIVE_STATUSES,
} from './secretaryChatModel';

/**
 * Сервер нумерует сообщения обсуждения (`Message.number`); номер читаем через
 * сужение: по нему видно, какие сообщения выпали из сдвинувшейся свежей
 * страницы канала (тот же приём, что в StrategyChat).
 */
type SequencedMessage = SecretaryMessage & { number?: number | null };

const sequenceOf = (message: SecretaryMessage): number | null => {
  const raw = (message as SequencedMessage).number;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
};

/** Дедупликация по id с сохранением порядка; при повторе id побеждает новое значение. */
const uniqueById = (items: SecretaryMessage[]): SecretaryMessage[] =>
  [...new Map(items.map(item => [item.id, item])).values()];

/**
 * Накопленная история по новой свежей странице: сообщения прежней страницы,
 * оказавшиеся раньше первой новой (сравнение по номеру), переносятся в `older`
 * без дублей по id (тот же контракт, что в StrategyChat).
 */
const carryOver = (
  older: SecretaryMessage[],
  previous: SecretaryMessage[],
  next: SecretaryMessage[],
): SecretaryMessage[] => {
  const head = next.length > 0 ? sequenceOf(next[0]) : null;
  if (head === null) return older;
  const dropped = previous.filter((item) => {
    const seq = sequenceOf(item);
    return seq !== null && seq < head;
  });
  if (dropped.length === 0) return older;
  return uniqueById([...older, ...dropped]).sort((left, right) => {
    const a = sequenceOf(left);
    const b = sequenceOf(right);
    if (a === null || b === null) return 0;
    return a - b;
  });
};

export interface SecretaryChatProps {
  projectId: string;
  /** Контролируемый черновик композера (живёт в точке монтирования). */
  draft: string;
  onDraftChange: (value: string | ((current: string) => string)) => void;
  /**
   * Запрос на доработку предложения (KnowledgeProposals → чат, §7.3): текст
   * дописывается в композер, поле ввода получает фокус.
   */
  refine?: { text: string; nonce: number } | null;
  /** Внешний сигнал перечитать канал (после решения по предложению). */
  reloadSignal?: number;
}

/**
 * Канал Даши (KNOW-04 §6.1, KNOW-04.1 В1): постоянный чат владельца с
 * системным секретарём проекта, один на проект. Данные — владельцем раздела:
 * чтение `GET /secretary/channel`, отправка с `Idempotency-Key`, обновление по
 * SSE `secretary.channel_changed` и опрос (~2 с), но только пока последний ход
 * в статусе queued/running (после завершения опрос останавливается).
 * Представление — универсальный AppTrekChat; устаревшие ответы отбрасываются
 * счётчиком поколений, как в StrategyChat.
 */
export function SecretaryChat({
  projectId,
  draft,
  onDraftChange,
  refine,
  reloadSignal,
}: SecretaryChatProps) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();
  const me = useAuth().session?.participant.id;
  const [data, setData] = useState<SecretaryChannel>();
  const [colleagues, setColleagues] = useState<Colleague[]>([]);
  const [older, setOlder] = useState<SecretaryMessage[]>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState('');
  const generation = useRef(0);
  const reads = useRef(0);
  const busy = useRef(false);
  const reading = useRef(false);
  const pollRef = useRef<() => void>(() => {});
  const dataRef = useRef<SecretaryChannel>();
  const loadErrorRef = useRef(false);
  const carried = useRef<{ older: SecretaryMessage[]; page: SecretaryMessage[] }>({
    older: [],
    page: [],
  });
  const carriedGeneration = useRef(0);
  const olderRef = useRef<SecretaryMessage[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  const hasActiveTurn = (channel?: SecretaryChannel): boolean =>
    !!channel?.turns.some(turn => SECRETARY_ACTIVE_STATUSES.includes(turn.status));

  const acceptPage = useCallback((next: SecretaryChannel) => {
    const merged = carryOver(carried.current.older, carried.current.page, next.messages);
    carried.current = { older: merged, page: next.messages };
    if (merged !== olderRef.current) {
      olderRef.current = merged;
      setOlder(merged);
    }
  }, []);

  const refresh = useCallback(async (epoch: number) => {
    const read = ++reads.current;
    const current = () => generation.current === epoch && reads.current === read;
    const started = carriedGeneration.current;
    try {
      const next = await client.secretaryChat.read(projectId);
      if (current()) {
        if (started !== carriedGeneration.current) {
          carried.current = { older: [], page: [] };
          olderRef.current = [];
          setOlder([]);
        }
        acceptPage(next);
        dataRef.current = next;
        setData(next);
        loadErrorRef.current = false;
        setLoadError(false);
      }
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        dataRef.current = undefined;
        setData(undefined);
        setOlder([]);
        setCursor(undefined);
        carried.current = { older: [], page: [] };
        olderRef.current = [];
        carriedGeneration.current += 1;
      }
      loadErrorRef.current = true;
      setLoadError(true);
    }
  }, [client, projectId, acceptPage]);

  useSecretaryUpdates(projectId, () => pollRef.current());

  useEffect(() => {
    const epoch = ++generation.current;
    // Опрос работает, только пока есть работа: канал ещё не прочитан,
    // последний ход queued/running или канал не читается после ошибки.
    // Внешние сигналы (SSE, решение по предложению) перечитывают всегда.
    const poll = async (force: boolean) => {
      if (reading.current || busy.current) return;
      if (!force && dataRef.current && !hasActiveTurn(dataRef.current) && !loadErrorRef.current) {
        return;
      }
      reading.current = true;
      try {
        await refresh(epoch);
      } finally {
        reading.current = false;
      }
    };
    pollRef.current = () => void poll(true);
    void poll(true);
    const timer = window.setInterval(() => void poll(false), 2000);
    return () => {
      ++generation.current;
      pollRef.current = () => {};
      window.clearInterval(timer);
    };
  }, [refresh]);

  // Портрет коллеги один во всех представлениях (UX-01.1); ошибка каталога
  // не ломает канал — чат работает на резервном хэше по participant_id.
  useEffect(() => {
    let alive = true;
    client.listColleagues()
      .then((list) => { if (alive) setColleagues(list); })
      .catch(() => { if (alive) setColleagues([]); });
    return () => { alive = false; };
  }, [client, projectId]);

  // Доработка предложения (§7.3): текст-заготовка дописывается в композер,
  // поле ввода получает фокус; сам запрос компонентом не отправляется.
  useEffect(() => {
    if (!refine) return;
    onDraftChange((current) => (current.trim() === '' ? refine.text : `${current}\n${refine.text}`));
    const input = rootRef.current?.querySelector<HTMLTextAreaElement>(
      '[data-testid="chat-input"]',
    );
    input?.focus();
  }, [refine?.nonce]);

  // Внешний сигнал (решение по предложению) — внеочередная перечитка.
  useEffect(() => {
    if (reloadSignal === undefined) return;
    pollRef.current();
  }, [reloadSignal]);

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
        setActionError(describeApiError(err, t).message);
      }
      // Перечитываем и после ошибки: например, 409 turn_in_progress — канал
      // мог измениться (ответ Даши, блокировка); черновик не теряется.
      await refresh(epoch);
    } finally {
      busy.current = false;
      if (generation.current === epoch) setPending(false);
    }
  }

  const active = hasActiveTurn(data);
  const canSend = !!data && data.owner && data.active && !pending && !!draft.trim() && !active;

  const send = () => {
    if (!data || !canSend) return;
    const body = { body: draft.trim(), client_message_id: client.secretaryChat.key() };
    void perform(async () => {
      // Идемпотентность: новый ключ на каждое отправление (бrief этапа 3).
      await client.secretaryChat.send(projectId, body, client.secretaryChat.key());
      onDraftChange('');
    });
  };

  // KNOW-04.2 (§8): остановка последнего активного хода с его поколением;
  // busy/pending защищают от повторного нажатия до перечитки канала.
  const activeTurn = data?.turns
    .filter(turn => SECRETARY_ACTIVE_STATUSES.includes(turn.status))
    .slice(-1)[0];
  const stop = () => {
    if (!data || !activeTurn || pending) return;
    void perform(async () => {
      await client.secretaryChat.stop(projectId, activeTurn.id, activeTurn.generation);
    });
  };

  const page = cursor === undefined ? data?.before : cursor;
  const timeline = uniqueById([...older, ...(data?.messages ?? [])]);

  const onLoadOlder = () => {
    if (page == null) return;
    void perform(async () => {
      const previous = await client.secretaryChat.read(projectId, page);
      const merged = uniqueById([...previous.messages, ...carried.current.older]);
      carried.current = { ...carried.current, older: merged };
      olderRef.current = merged;
      setOlder(merged);
      setCursor(previous.before);
    });
  };

  const onOpenTeam = () => navigate(`/projects/${projectId}/team`);

  if (data) {
    return (
      <div ref={rootRef} className="secretary-chat">
        <AppTrekChat
          model={buildSecretaryChatModel({
            channel: { ...data, messages: timeline },
            colleagues,
            me,
            lang,
            t,
            draft,
            onDraftChange,
            onSend: send,
            canSend,
            pending,
            actionError,
            onLoadOlder,
            onOpenTeam,
            onRetry: () => void pollRef.current(),
            onStop: stop,
          })}
          testId="secretary-chat"
          showTitle={false}
          ariaLabel={t('secretary.title')}
        />
      </div>
    );
  }

  if (loadError) {
    return (
      <div ref={rootRef} className="secretary-chat">
        <AppTrekChat
          model={{
            participants: [],
            messages: [],
            loadError: true,
            error: t('secretary.loadError'),
            onRetry: () => void pollRef.current(),
          }}
          testId="secretary-chat"
          showTitle={false}
          ariaLabel={t('secretary.title')}
        />
      </div>
    );
  }

  return null;
}
