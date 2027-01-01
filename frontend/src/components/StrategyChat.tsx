import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, managementChat } from '../api/client';
import { apiReasonCode, describeApiError } from '../api/errors';
import type {
  Attachment,
  Colleague,
  Project,
  StrategyChannel,
  StrategyMessage,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useManagementUpdates } from '../realtime/EventStreamProvider';
import {
  AppTrekChat,
  chatStrings,
  type ChatAttachmentDraft,
} from '../shared/chat';
import { ManagementProposalDialog } from './ManagementProposalDialog';
import {
  buildStrategyChatModel,
  chatErrorText,
  STRATEGY_ACTIVE_STATUSES,
  type StrategySendTarget,
} from './strategyChatModel';

/* Лимиты вложений (этап UX-CHAT-02 D) — зеркальное отражение серверных:
   изображения png/jpeg/webp ≤ 5 МиБ (суммарно ≤ 10 МиБ на сообщение),
   текст txt/md/csv/json ≤ 1 МиБ, не более 10 вложений на сообщение. */
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json']);
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TOTAL_MAX_BYTES = 10 * 1024 * 1024;
const TEXT_MAX_BYTES = 1024 * 1024;
const MAX_ATTACHMENTS = 10;

interface DraftPlan {
  kind: 'image' | 'text';
  ok: boolean;
  error?: string;
}

/**
 * Предварительная валидация файла на клиенте: неподходящие сразу получают
 * черновик с ошибкой, без сетевого запроса. Суммарный объём изображений
 * считается по уже принятым черновикам сообщения.
 */
function classifyFile(file: File, s: ReturnType<typeof chatStrings>, imageTotalBytes: number): DraftPlan {
  const dot = file.name.lastIndexOf('.');
  const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (file.type.startsWith('image/')) {
    if (!IMAGE_MIME_TYPES.has(file.type)) {
      return { kind: 'image', ok: false, error: s.unsupportedType };
    }
    if (file.size > IMAGE_MAX_BYTES || imageTotalBytes + file.size > IMAGE_TOTAL_MAX_BYTES) {
      return { kind: 'image', ok: false, error: s.fileTooLarge };
    }
    return { kind: 'image', ok: true };
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (file.size > TEXT_MAX_BYTES) {
      return { kind: 'text', ok: false, error: s.fileTooLarge };
    }
    return { kind: 'text', ok: true };
  }
  return { kind: 'text', ok: false, error: s.unsupportedType };
}

/**
 * Сервер нумерует сообщения обсуждения (`Message.number`), но публичный тип
 * `StrategyMessage` этого поля не описывает. Номер читаем через сужение: по нему
 * видно, какие сообщения выпали из сдвинувшейся свежей страницы канала.
 */
type SequencedMessage = StrategyMessage & { number?: number | null };

const sequenceOf = (message: StrategyMessage): number | null => {
  const raw = (message as SequencedMessage).number;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
};

/** Дедупликация по id с сохранением порядка; при повторе id побеждает новое значение. */
const uniqueById = (items: StrategyMessage[]): StrategyMessage[] =>
  [...new Map(items.map(item => [item.id, item])).values()];

/**
 * Собирает накопленную историю по новой свежей странице: сообщения прежней
 * страницы, оказавшиеся раньше первой новой (сравнение по номеру), переносятся
 * в `older` без дублей по id — лента остаётся непрерывной, когда приходит
 * новое сообщение. Без номеров переносить нечего.
 */
const carryOver = (older: StrategyMessage[], previous: StrategyMessage[], next: StrategyMessage[]): StrategyMessage[] => {
  const head = next.length > 0 ? sequenceOf(next[0]) : null;
  if (head === null) return older;
  const dropped = previous.filter((item) => {
    const seq = sequenceOf(item);
    return seq !== null && seq < head;
  });
  if (dropped.length === 0) return older;
  // Накопленная история — строго по номеру: выпавшие сообщения ложатся между
  // «Загрузить ещё» и свежей страницей, даже если их номера позже накопленных.
  return uniqueById([...older, ...dropped]).sort((left, right) => {
    const a = sequenceOf(left);
    const b = sequenceOf(right);
    if (a === null || b === null) return 0;
    return a - b;
  });
};

/**
 * Стратегическая сессия проекта (PRJ-01.4): постоянный чат владельца с
 * назначенными менеджером проекта и техническим советником. История хранится
 * на сервере в отдельном обсуждении kind='strategy', не смешиваясь с планом.
 * Представление — универсальный компонент AppTrekChat (UX-CHAT-01).
 */
export function StrategyChat({ project, taskId, onApplied }: {
  project: Pick<Project, 'id'>; taskId?: string; onApplied?: () => void;
}) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();
  const me = useAuth().session?.participant.id;
  const projectId = project.id;
  const [data, setData] = useState<StrategyChannel>();
  const [colleagues, setColleagues] = useState<Colleague[]>([]);
  const [older, setOlder] = useState<StrategyMessage[]>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<StrategySendTarget>('all');
  const [picked, setPicked] = useState(false);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState('');
  const [proposalId, setProposalId] = useState<string>();
  // Черновики вложений (этап D): локальные id — crypto.randomUUID или счётчик;
  // файл, ответ сервера, AbortController и object URL держим в ref-картах.
  const [drafts, setDrafts] = useState<ChatAttachmentDraft[]>([]);
  const draftsRef = useRef<ChatAttachmentDraft[]>([]);
  const attachmentFiles = useRef(new Map<string, File>());
  const attachmentUploads = useRef(new Map<string, Attachment>());
  const attachmentAbort = useRef(new Map<string, AbortController>());
  const attachmentUrls = useRef(new Map<string, string>());
  const attachmentSeq = useRef(0);
  const generation = useRef(0);
  const reads = useRef(0);
  const busy = useRef(false);
  const pollRef = useRef<() => void>(() => {});
  const request = useRef<{ fingerprint: string; key: string }>();
  // Зеркало накопленного для сборки ленты в `refresh`: свежая страница канала
  // сдвигается с каждым новым сообщением, и выпавшие из неё сообщения должны
  // перейти в `older`, а не пропасть посередине ленты. Обновляются согласованно
  // в одном колбэке под новую страницу `next`.
  const carried = useRef<{ older: StrategyMessage[]; page: StrategyMessage[] }>({ older: [], page: [] });
  // Поколение накопления: сбрасывается при смене проекта и на 401/403/404,
  // чтобы запрос, начавшийся до сброса, не дописал старую историю.
  const carriedGeneration = useRef(0);
  // Текущее значение state `older` для сравнения по ссылке (без лишних setState).
  const olderRef = useRef<StrategyMessage[]>([]);

  const acceptPage = useCallback((next: StrategyChannel) => {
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
      const next = taskId ? await client.getStrategyChannel(projectId, undefined, taskId)
        : await client.getStrategyChannel(projectId);
      if (current()) {
        if (started !== carriedGeneration.current) {
          carried.current = { older: [], page: [] };
          olderRef.current = [];
          setOlder([]);
        }
        acceptPage(next);
        setData(next);
        setLoadError(false);
      }
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setData(undefined);
        setOlder([]);
        setCursor(undefined);
        carried.current = { older: [], page: [] };
        olderRef.current = [];
        carriedGeneration.current += 1;
      }
      setLoadError(true);
    }
  }, [client, projectId, taskId, acceptPage]);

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

  // Портрет коллеги один во всех представлениях (UX-01.1): каталог коллег —
  // единственный источник `portrait_path`. Ошибка загрузки каталога не показывается
  // и не ломает канал: чат продолжает работать на резервном хэше по participant_id.
  useEffect(() => {
    let alive = true;
    client.listColleagues()
      .then((list) => { if (alive) setColleagues(list); })
      .catch(() => { if (alive) setColleagues([]); });
    return () => { alive = false; };
  }, [client, projectId]);

  useEffect(() => {
    if (!data || picked) return;
    const { lead, advisor } = data.participants;
    if (!taskId && lead.available && advisor.available) setTarget('all');
    else if (lead.available) setTarget('lead');
    else if (advisor.available) setTarget('advisor');
  }, [data, picked, taskId]);

  /** Единая точка записи черновиков: ref-зеркало даёт синхронную валидацию лимитов. */
  const writeDrafts = useCallback((next: ChatAttachmentDraft[]) => {
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  /** Точечная правка одного черновика: ref и состояние меняются согласованно. */
  const patchDraft = useCallback((id: string, patch: (item: ChatAttachmentDraft) => ChatAttachmentDraft) => {
    writeDrafts(draftsRef.current.map((item) => (item.id === id ? patch(item) : item)));
  }, [writeDrafts]);

  /** Загрузка одного черновика; повтор — тот же File с новым запросом. */
  const uploadDraft = useCallback((id: string) => {
    const file = attachmentFiles.current.get(id);
    if (!file) return;
    const controller = new AbortController();
    attachmentAbort.current.set(id, controller);
    client.uploadAttachment(projectId, file, controller.signal)
      .then((attachment) => {
        attachmentUploads.current.set(id, attachment);
        patchDraft(id, (item) => ({ ...item, status: 'ready', error: null, retry: undefined }));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const fallback = err instanceof Error ? err.message : String(err);
        const error = chatErrorText(chatStrings(lang), apiReasonCode(err), fallback);
        patchDraft(id, (item) => ({
          ...item,
          status: 'error',
          error,
          retry: () => {
            patchDraft(id, (current) => ({
              ...current,
              status: 'uploading',
              error: null,
              retry: undefined,
            }));
            uploadDraft(id);
          },
        }));
      })
      .finally(() => {
        if (attachmentAbort.current.get(id) === controller) attachmentAbort.current.delete(id);
      });
  }, [client, projectId, lang, patchDraft]);

  /** Приём новых файлов: валидация без сети, изображения получают локальное превью. */
  const addFiles = useCallback((files: File[]) => {
    const strings = chatStrings(lang);
    const next = [...draftsRef.current];
    let imageTotal = next
      .filter((item) => item.kind === 'image' && item.status !== 'error')
      .reduce((sum, item) => sum + item.sizeBytes, 0);
    for (const file of files) {
      const id = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `att-${++attachmentSeq.current}`;
      if (next.length >= MAX_ATTACHMENTS) {
        next.push({
          id,
          filename: file.name,
          mime: file.type,
          sizeBytes: file.size,
          kind: file.type.startsWith('image/') ? 'image' : 'text',
          status: 'error',
          previewUrl: null,
          error: strings.attachmentLimit,
          onRemove: () => removeAttachmentRef.current(id),
        });
        continue;
      }
      const plan = classifyFile(file, strings, imageTotal);
      const previewUrl = plan.ok && plan.kind === 'image' ? URL.createObjectURL(file) : null;
      if (previewUrl) attachmentUrls.current.set(id, previewUrl);
      if (plan.ok) {
        attachmentFiles.current.set(id, file);
        imageTotal += plan.kind === 'image' ? file.size : 0;
      }
      next.push({
        id,
        filename: file.name,
        mime: file.type,
        sizeBytes: file.size,
        kind: plan.kind,
        status: plan.ok ? 'uploading' : 'error',
        previewUrl,
        error: plan.ok ? null : plan.error ?? null,
        onRemove: () => removeAttachmentRef.current(id),
      });
      if (plan.ok) uploadDraft(id);
    }
    writeDrafts(next);
  }, [lang, uploadDraft, writeDrafts]);

  /** Удаление черновика: снимаем загрузку, освобождаем object URL, чистим карты. */
  const removeAttachment = useCallback((id: string) => {
    attachmentAbort.current.get(id)?.abort();
    attachmentAbort.current.delete(id);
    const url = attachmentUrls.current.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      attachmentUrls.current.delete(id);
    }
    attachmentFiles.current.delete(id);
    attachmentUploads.current.delete(id);
    writeDrafts(draftsRef.current.filter((item) => item.id !== id));
  }, [writeDrafts]);

  // onRemove в черновиках замыкается на актуальный обработчик без пересоздания
  // самих черновиков при каждом рендере.
  const removeAttachmentRef = useRef(removeAttachment);
  useEffect(() => {
    removeAttachmentRef.current = removeAttachment;
  }, [removeAttachment]);

  /** Очистка черновиков после успешной отправки: abort + revokeObjectURL. */
  const clearDrafts = useCallback(() => {
    for (const controller of attachmentAbort.current.values()) controller.abort();
    attachmentAbort.current.clear();
    for (const url of attachmentUrls.current.values()) URL.revokeObjectURL(url);
    attachmentUrls.current.clear();
    attachmentFiles.current.clear();
    attachmentUploads.current.clear();
    writeDrafts([]);
  }, [writeDrafts]);

  // Размонтирование: не оставляем висящих запросов и object URL.
  useEffect(() => () => {
    for (const controller of attachmentAbort.current.values()) controller.abort();
    for (const url of attachmentUrls.current.values()) URL.revokeObjectURL(url);
  }, []);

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

  const lead = data?.participants.lead;
  const advisor = data?.participants.advisor;
  const targetReady = target === 'all'
    ? !!lead?.available && !!advisor?.available
    : target === 'lead' ? !!lead?.available : !!advisor?.available;
  const active = !!data?.turns.some(turn => STRATEGY_ACTIVE_STATUSES.includes(turn.status));
  // Сообщение может состоять только из вложений: текст или хотя бы одно готовое
  // вложение; черновики в загрузке/ошибке отправку блокируют (этап D).
  const readyAttachmentIds = drafts
    .filter((item) => item.status === 'ready')
    .map((item) => attachmentUploads.current.get(item.id)?.id)
    .filter((id): id is string => Boolean(id));
  const attachmentsSettled = drafts.every((item) => item.status === 'ready');
  const canSend = !!data && data.owner && data.active && !pending
    && (!!draft.trim() || readyAttachmentIds.length > 0)
    && targetReady && !active && attachmentsSettled;

  const send = () => {
    if (!data || !canSend) return;
    const body = {
      body: draft.trim(), target,
      lead_version: data.lead_version, advisor_version: data.advisor_version,
      attachment_ids: readyAttachmentIds,
    };
    const fingerprint = JSON.stringify(body);
    void perform(async () => {
      if (request.current?.fingerprint !== fingerprint) {
        request.current = { fingerprint, key: managementChat.key() };
      }
      if (taskId) await client.sendStrategyMessage(projectId, body, request.current.key, taskId);
      else await client.sendStrategyMessage(projectId, body, request.current.key);
      request.current = undefined;
      setDraft('');
      clearDrafts();
    });
  };

  const page = cursor === undefined ? data?.before : cursor;
  const timeline = uniqueById([...older, ...(data?.messages ?? [])]);

  const onLoadOlder = () => {
    if (page == null) return;
    void perform(async () => {
      const previous = taskId ? await client.getStrategyChannel(projectId, page, taskId)
        : await client.getStrategyChannel(projectId, page);
      const merged = uniqueById([...previous.messages, ...carried.current.older]);
      carried.current = { ...carried.current, older: merged };
      olderRef.current = merged;
      setOlder(merged);
      setCursor(previous.before);
    });
  };

  const onOpenTeam = () => navigate(`/projects/${projectId}/team`);
  const label = t(taskId ? 'task.tabManagement' : 'strategy.title');
  const testId = taskId ? 'task-management-chat' : 'strategy-chat';

  if (data) {
    const model = buildStrategyChatModel({
        channel: { ...data, messages: timeline },
        colleagues,
        me,
        lang,
        t,
        target,
        onTargetChange: (value) => { setPicked(true); setTarget(value); },
        draft,
        onDraftChange: setDraft,
        onSend: send,
        canSend,
        pending,
        actionError,
        drafts,
        onFiles: addFiles,
        onLoadOlder,
        onControlTurn: (turn, action) => void perform(() => taskId
          ? client.controlStrategyTurn(projectId, turn.id, action, turn.generation, taskId)
          : client.controlStrategyTurn(projectId, turn.id, action, turn.generation)),
        onOpenTeam,
        onRetry: () => void pollRef.current(),
    });
    const proposals = data.proposals ?? [];
    const proposal = proposals.find((item) => item.id === proposalId);
    model.activity = [...(model.activity ?? []), ...proposals.slice(-5).map((item) => ({
      id: item.id,
      label: t(item.payload.kind === 'draft_spec' ? 'mgt02.proposedSpec' : 'mgt02.proposedTasks'),
      reason: t(`mgt02.proposal.${item.status}`),
      actions: [{ id: 'view', label: t('mgt02.viewProposal'), onClick: () => setProposalId(item.id) }],
    }))];
    return <>
      {taskId && data.origin && <Link className="link" to={`/projects/${projectId}/strategy`}>{t('mgt02.proposalSource')}</Link>}
      <AppTrekChat model={model} mode={taskId ? 'compact' : 'full'} testId={testId} showTitle={false} ariaLabel={label} />
      {proposal && <ManagementProposalDialog
        proposal={proposal}
        source={timeline.find((message) => message.id === proposal.source_message_id)}
        canDecide={data.owner && data.active}
        pending={pending}
        error={actionError}
        onClose={() => setProposalId(undefined)}
        onDecision={(decision) => void perform(async () => {
          await client.decideManagementProposal(projectId, proposal.id, proposal.digest, decision, taskId);
          onApplied?.();
        })}
      />}
    </>;
  }

  if (loadError) {
    return <AppTrekChat
      model={{
        participants: [],
        messages: [],
        loadError: true,
        error: t('strategy.loadError'),
        onRetry: () => void pollRef.current(),
      }}
      testId={testId}
      showTitle={false}
      ariaLabel={label}
    />;
  }

  return null;
}
