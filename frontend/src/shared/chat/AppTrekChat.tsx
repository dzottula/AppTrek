import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { useI18n } from '../../i18n';
import { Avatar, Button, IconButton } from '../ds';
import { useModal, markEscapeHandled } from '../ds/useModal';
import { cx } from '../ui/cx';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconCollapse,
  IconCopy,
  IconDocuments,
  IconExpand,
  IconInfo,
  IconMic,
  IconMore,
  IconPlay,
  IconPlus,
  IconStop,
  IconTeam,
} from '../ui/icons';
import { ChatMarkdown } from './ChatMarkdown';
import { MESSAGE_TEXT_CHARS, TEXT_PROMPT_CHARS } from './chatAttachments';
import { chatStrings, type ChatLang, type ChatStrings } from './chatText';
import { formatChatDay, formatChatTime } from './markdown';
import type {
  AppTrekChatProps,
  ChatActivityItem,
  ChatAddressee,
  ChatAttachmentDraft,
  ChatDetail,
  ChatMessageAction,
  ChatMessageItem,
  ChatModel,
  ChatParticipant,
} from './types';
import './chat.css';

const CONTINUED_WINDOW_MS = 5 * 60 * 1000;
const COPIED_TIMEOUT_MS = 1600;
const STICK_THRESHOLD_PX = 80;

/** Допустимые файлы во вложениях: подборщик ОС фильтрует по mime и расширению. */
const FILE_INPUT_ACCEPT =
  'image/png,image/jpeg,image/webp,text/plain,text/markdown,text/csv,application/json,.txt,.md,.csv,.json';

/**
 * Размер файла по-человечески: байты → КБ/МБ/ГБ, дробная часть через запятую
 * с одним знаком (`12,4 КБ`). Локаль не привлекаем — словарь чата ru-первый.
 */
export function formatBytes(bytes: number): string {
  const units = ['Б', 'КБ', 'МБ', 'ГБ'] as const;
  let value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  const text =
    unit === 0 || Number.isInteger(rounded)
      ? String(rounded)
      : rounded.toFixed(1).replace('.', ',');
  return `${text} ${units[unit]}`;
}

/** Событие переноса несёт файлы (а не текст/ссылку): ориентируемся по types. */
function dragHasFiles(event: ReactDragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

export type CopyState = 'copied' | 'error';

/**
 * Запасной путь копирования без Clipboard API: в небезопасном контексте
 * (`http://<IP-в-локальной-сети>`) `navigator.clipboard` отсутствует.
 * Временная readonly-textarea вне потока раскладки, `select()` + `execCommand('copy')`,
 * затем удаление и возврат прежнего фокуса. Возвращает `true`, только если
 * команда реально сработала.
 */
function copyViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.setAttribute('aria-hidden', 'true');
  area.setAttribute('tabindex', '-1');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.width = '1px';
  area.style.height = '1px';
  area.style.padding = '0';
  area.style.border = 'none';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.appendChild(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = document.execCommand('copy') === true;
  } catch {
    ok = false;
  } finally {
    area.remove();
    previousFocus?.focus({ preventScroll: true });
  }
  return ok;
}

export type FeedChangeKind = 'append' | 'prepend' | 'growth' | 'reset';

/**
 * Классификация изменения ленты по идентификаторам:
 * - `append` — сообщения добавились в конец (прежний первый id на месте, конец новый);
 * - `prepend` — догрузилась история сверху (новый первый id, прежний первый присутствует);
 * - `growth` — состав тот же, но высота содержимого выросла (Markdown/шрифт);
 * - `reset` — сброс или замена ленты (прежний первый id не найден либо список стал короче).
 */
export function classifyFeedChange(prevIds: string[], nextIds: string[]): FeedChangeKind {
  if (prevIds.length === 0) {
    return 'reset';
  }
  if (nextIds.length === 0 || nextIds.length < prevIds.length) {
    return 'reset';
  }
  if (nextIds.length === prevIds.length) {
    const same = prevIds.every((id, index) => nextIds[index] === id);
    return same ? 'growth' : 'reset';
  }
  // Длина выросла: append, если прежний первый id остался первым.
  if (nextIds[0] === prevIds[0]) {
    return 'append';
  }
  // prepend: новый первый id, а прежний первый id присутствует дальше
  // и блок прежних сообщений идёт подряд в том же порядке.
  const pivot = nextIds.indexOf(prevIds[0]);
  if (pivot > 0) {
    const ordered = prevIds.every((id, index) => nextIds[pivot + index] === id);
    return ordered ? 'prepend' : 'reset';
  }
  return 'reset';
}

/** Элемент сообщения в ленте по его идентификатору. */
function findMessageElement(container: HTMLElement, id: string): HTMLElement | null {
  const found =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : null;
  if (found !== null) {
    const node = container.querySelector<HTMLElement>(`[data-message-id="${found}"]`);
    if (node) {
      return node;
    }
  }
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]');
  for (const node of Array.from(nodes)) {
    if (node.getAttribute('data-message-id') === id) {
      return node;
    }
  }
  return null;
}

/** Смещение элемента внутри прокручиваемого контейнера (в пикселях). */
function offsetTopWithin(container: HTMLElement, node: HTMLElement): number | null {
  // offsetTop считается от ближайшего позиционированного предка: поднимаемся
  // до прокручиваемой колонки (обычно `.apptrek-chat__thread` или сам контейнер).
  let top = node.offsetTop;
  let parent = node.offsetParent as HTMLElement | null;
  let guard = 0;
  while (parent && parent !== container && container.contains(parent) && guard < 32) {
    top += parent.offsetTop;
    parent = parent.offsetParent as HTMLElement | null;
    guard += 1;
  }
  return Number.isFinite(top) ? top : null;
}

/** Сначала Clipboard API, при отсутствии или отказе — запасной путь. Никогда не бросает. */
export async function copyChatText(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Отказ (небезопасный контекст, нет разрешения) — пробуем запасной путь.
    }
  }
  return copyViaExecCommand(text);
}

/** Enter без модификаторов отправляет сообщение; Shift+Enter — перенос строки. */
export function shouldSendOnKeyDown(
  event: Pick<
    KeyboardEvent,
    'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing' | 'keyCode' | 'repeat'
  >,
): boolean {
  if (event.key !== 'Enter') {
    return false;
  }
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.isComposing || event.keyCode === 229 || event.repeat) {
    return false;
  }
  return true;
}

export interface ComposerHeightMetrics {
  /** Высота поля в пикселях: от одной строки покоя до `maxLines` при наборе. */
  height: number;
  /** Контент выше `maxLines` — включаем внутреннюю прокрутку поля. */
  scrollable: boolean;
}

/**
 * Чистый расчёт авто-высоты поля ввода (этап UX-CHAT-02): пустое поле — ровно
 * одна строка, максимум — `maxLines` (по умолчанию 8), дальше внутренняя
 * прокрутка. Вынесена без обращения к layout-движку, чтобы юнит-тест проверял
 * границы числами, а не через jsdom.
 */
export function composerHeightMetrics(
  scrollHeight: number,
  lineHeight: number,
  paddingTop: number,
  paddingBottom: number,
  maxLines = 8,
): ComposerHeightMetrics {
  const padding = paddingTop + paddingBottom;
  const single = Math.ceil(lineHeight + padding);
  const max = Math.ceil(lineHeight * maxLines + padding);
  const height = Math.min(Math.max(Math.max(Math.ceil(scrollHeight), single), single), max);
  return { height, scrollable: scrollHeight > max };
}

function parseIso(iso?: string | null): Date | null {
  if (!iso) {
    return null;
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayKeyOf(date: Date | null): string {
  if (!date) {
    return 'today';
  }
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/* ---------- Шапка ---------- */

function ParticipantBadge({ participant }: { participant: ChatParticipant }) {
  if (participant.missing) {
    return (
      <div
        className="apptrek-chat-person apptrek-chat-person--missing"
        title={participant.reason ?? undefined}
        data-testid={`chat-participant-${participant.id}`}
      >
        <span className="apptrek-chat-person__text">
          <span className="apptrek-chat-person__role">{participant.role}</span>
          <span className="apptrek-chat-person__name">{participant.name}</span>
        </span>
        {participant.assign ? (
          <button
            type="button"
            className="apptrek-chat-person__assign"
            onClick={participant.assign.onClick}
            disabled={participant.assign.disabled}
          >
            {participant.assign.label}
          </button>
        ) : null}
      </div>
    );
  }
  const unavailable = participant.available === false;
  return (
    <span
      className={cx('apptrek-chat-person', unavailable && 'apptrek-chat-person--unavailable')}
      title={participant.reason ?? undefined}
      data-testid={`chat-participant-${participant.id}`}
    >
      <Avatar name={participant.name} size={30} portrait={participant.portrait} />
      <span className="apptrek-chat-person__text">
        <span className="apptrek-chat-person__name">{participant.name}</span>
        <span className="apptrek-chat-person__role">{participant.role}</span>
      </span>
    </span>
  );
}

interface HeadProps {
  model: ChatModel;
  showTitle: boolean;
  full: boolean;
  mode: 'full' | 'compact';
  fullLabel: string;
  exitLabel: string;
  onToggleFull: () => void;
}

function ChatHead({ model, showTitle, full, mode, fullLabel, exitLabel, onToggleFull }: HeadProps) {
  const titleVisible = Boolean(model.title) && (showTitle || full);
  return (
    <div className="apptrek-chat__head">
      {titleVisible ? <h2 className="apptrek-chat__title">{model.title}</h2> : null}
      <div className="apptrek-chat__team">
        {model.participants.map((participant) => (
          <ParticipantBadge key={participant.id} participant={participant} />
        ))}
      </div>
      <div className="apptrek-chat__head-actions">
        {model.participantsAction ? (
          <IconButton
            label={model.participantsAction.label}
            size="sm"
            variant="ghost"
            onClick={model.participantsAction.onClick}
          >
            <IconTeam size={16} />
          </IconButton>
        ) : null}
        {mode === 'full' ? (
          <IconButton
            label={full ? exitLabel : fullLabel}
            size="sm"
            variant="ghost"
            aria-pressed={full}
            onClick={onToggleFull}
            data-testid="chat-fullscreen"
          >
            {full ? <IconCollapse size={16} /> : <IconExpand size={16} />}
          </IconButton>
        ) : null}
      </div>
    </div>
  );
}

/* ---------- Сообщение ---------- */

function DetailsList({ details }: { details: ChatDetail[] }) {
  return (
    <dl className="apptrek-chat-details">
      {details.map((detail, index) => (
        <div key={`${detail.label}-${index}`} style={{ display: 'contents' }}>
          <dt>{detail.label}</dt>
          <dd>{detail.value}</dd>
        </div>
      ))}
    </dl>
  );
}

interface MessageProps {
  message: ChatMessageItem;
  mine: boolean;
  continued: boolean;
  lastInGroup: boolean;
  lang: ChatLang;
  s: ChatStrings;
  copyState: CopyState | null;
  onCopy: (message: ChatMessageItem) => void;
  messageActions?: ChatMessageAction[];
}

function ChatMessageView({
  message,
  mine,
  continued,
  lastInGroup,
  lang,
  s,
  copyState,
  onCopy,
  messageActions,
}: MessageProps) {
  const author = message.author;
  const time = message.createdAt ? formatChatTime(message.createdAt, lang) : '';
  const hasActions = Boolean(messageActions && messageActions.length > 0);

  const copyButton = (
    <IconButton
      className={cx('apptrek-chat-copy', copyState === 'error' && 'apptrek-chat-copy--error')}
      label={
        copyState === 'copied' ? s.copied : copyState === 'error' ? s.copyFailed : s.copy
      }
      size="sm"
      variant="ghost"
      onClick={() => onCopy(message)}
    >
      {copyState === 'copied' ? <IconCheck size={14} /> : <IconCopy size={14} />}
    </IconButton>
  );

  const actionsGroup = hasActions ? (
    <span role="group" aria-label={s.messageActions}>
      {(messageActions ?? []).map((action) => (
        <IconButton
          key={action.id}
          label={action.label}
          size="sm"
          variant="ghost"
          onClick={() => action.onSelect(message)}
        >
          {action.icon ?? <IconMore size={14} />}
        </IconButton>
      ))}
    </span>
  ) : null;

  const timeNode =
    lastInGroup && time ? <span className="apptrek-chat-msg__time">{time}</span> : null;

  return (
    <article
      className={cx(
        'apptrek-chat-msg',
        mine && 'apptrek-chat-msg--mine',
        continued && 'apptrek-chat-msg--continued',
      )}
      data-testid={`chat-message-${message.id}`}
      data-message-id={message.id}
      data-mine={mine ? 'true' : undefined}
    >
      {!mine && author ? (
        <span className="apptrek-chat-msg__avatar">
          <Avatar name={author.name} size={30} portrait={author.portrait} />
        </span>
      ) : null}
      <div className="apptrek-chat-msg__main">
        {!mine && !continued && author ? (
          <div className="apptrek-chat-msg__meta">
            <span className="apptrek-chat-msg__name">{author.name}</span>
            {author.role ? <span className="apptrek-chat-msg__role">{author.role}</span> : null}
          </div>
        ) : null}
        <div className="apptrek-chat-msg__body">
          <ChatMarkdown content={message.body} />
        </div>
        {message.attachments && message.attachments.length > 0 ? (
          <div className="apptrek-chat-attachlist">
            {message.attachments.map((attachment) =>
              attachment.kind === 'image' ? (
                <a
                  key={attachment.id}
                  className="apptrek-chat-attachlist__image"
                  href={attachment.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={s.openAttachment}
                  title={s.imagesCurrentOnlyHint}
                >
                  <img
                    src={attachment.url}
                    alt={attachment.filename}
                    loading="lazy"
                  />
                </a>
              ) : (
                <a
                  key={attachment.id}
                  className="apptrek-chat-attachlist__file"
                  href={attachment.url}
                  target="_blank"
                  rel="noreferrer"
                  download
                  aria-label={s.downloadAttachment}
                  title={attachment.filename}
                >
                  <IconDocuments size={14} />
                  <span className="apptrek-chat-attachlist__name">{attachment.filename}</span>
                  <span className="apptrek-chat-attachlist__size">
                    {formatBytes(attachment.sizeBytes)}
                  </span>
                </a>
              ),
            )}
          </div>
        ) : null}
        <div className="apptrek-chat-msg__foot">
          {mine ? (
            <>
              {timeNode}
              {copyButton}
              {actionsGroup}
            </>
          ) : (
            <>
              {copyButton}
              {actionsGroup}
              {timeNode}
            </>
          )}
        </div>
        {message.details && message.details.length > 0 ? (
          <details className="apptrek-chat-msg__details">
            <summary>{s.details}</summary>
            <DetailsList details={message.details} />
          </details>
        ) : null}
      </div>
    </article>
  );
}

/* ---------- Активность ---------- */

function ActivityRow({ item }: { item: ChatActivityItem }) {
  return (
    <div
      className={cx('apptrek-chat-turn', item.tone === 'blocked' && 'apptrek-chat-turn--blocked')}
      data-testid={`chat-activity-${item.id}`}
      role="status"
    >
      {item.busy ? (
        <span className="apptrek-chat-turn__dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      ) : null}
      <span className="apptrek-chat-turn__label">{item.label}</span>
      {item.reason ? <span className="apptrek-chat-turn__reason">{item.reason}</span> : null}
      {item.actions && item.actions.length > 0
        ? item.actions.map((action) => (
            <Button
              key={action.id}
              size="sm"
              variant="secondary"
              pending={action.pending}
              disabled={action.disabled || action.pending}
              onClick={action.onClick}
              icon={
                action.icon === 'stop' ? (
                  <IconStop size={14} />
                ) : action.icon === 'resume' ? (
                  <IconPlay size={14} />
                ) : undefined
              }
            >
              {action.label}
            </Button>
          ))
        : null}
    </div>
  );
}

/* ---------- Выбор адресата ---------- */

interface AddresseePickerProps {
  addressees: ChatAddressee[];
  current: ChatAddressee;
  s: ChatStrings;
  disabled: boolean;
  onChange: (id: string) => void;
}

function AddresseePicker({ addressees, current, s, disabled, onChange }: AddresseePickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) {
      buttonRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!open) {
      return;
    }
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
      '.apptrek-chat__menu-item:not(:disabled)',
    );
    items?.[0]?.focus();

    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    // Фаза захвата: меню адресатов — верхний слой поверх полноэкранного режима
    // чата. Первое нажатие Escape закрывает только меню (фокус возвращается на
    // кнопку выбора адресата); событие помечается обработанным, поэтому
    // useModal/полноэкранный режим не закроется в этом же нажатии.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      markEscapeHandled(event);
      close(true);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, close]);

  return (
    <div className="apptrek-chat__target" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="apptrek-chat__target-btn"
        aria-haspopup="true"
        aria-expanded={open}
        title={s.addressee}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="apptrek-chat__target-text">
          {s.addresseePrefix}:{' '}
          <span className="apptrek-chat__target-value">{current.label}</span>
        </span>
        <IconChevronDown size={14} />
      </button>
      {open ? (
        <div className="apptrek-chat__menu" role="group" aria-label={s.addressee} ref={menuRef}>
          {addressees.map((addressee) => {
            const selected = addressee.id === current.id;
            const hint = addressee.available
              ? addressee.hint
              : addressee.reason ?? addressee.hint;
            return (
              <button
                key={addressee.id}
                type="button"
                className="apptrek-chat__menu-item"
                aria-pressed={addressee.id === current.id}
                disabled={!addressee.available}
                title={addressee.available ? undefined : addressee.reason ?? undefined}
                onClick={() => {
                  setOpen(false);
                  onChange(addressee.id);
                }}
              >
                <span className="apptrek-chat__menu-text">
                  <span className="apptrek-chat__menu-label">{addressee.label}</span>
                  {hint ? <span className="apptrek-chat__menu-hint">{hint}</span> : null}
                </span>
                {selected ? (
                  <IconCheck className="apptrek-chat__menu-check" size={14} />
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- Вложения композера ---------- */

/** Компактный чип черновика вложения: миниатюра/иконка, имя, состояние. */
function AttachmentChip({ draft, s }: { draft: ChatAttachmentDraft; s: ChatStrings }) {
  const title = [draft.filename, formatBytes(draft.sizeBytes), draft.error ?? undefined]
    .filter(Boolean)
    .join(' · ');
  return (
    <span
      className={cx('apptrek-chat-attach', `apptrek-chat-attach--${draft.status}`)}
      aria-busy={draft.status === 'uploading' || undefined}
      title={title}
    >
      {draft.kind === 'image' && draft.previewUrl ? (
        <img className="apptrek-chat-attach__thumb" src={draft.previewUrl} alt="" />
      ) : (
        <IconDocuments className="apptrek-chat-attach__icon" size={16} />
      )}
      <span className="apptrek-chat-attach__text">
        <span className="apptrek-chat-attach__name">{draft.filename}</span>
        {draft.status === 'uploading' ? (
          <span className="apptrek-chat-attach__state">{s.uploading}</span>
        ) : draft.status === 'error' && draft.error ? (
          <span className="apptrek-chat-attach__state apptrek-chat-attach__state--error">
            {draft.error}
          </span>
        ) : (
          <span className="apptrek-chat-attach__size">{formatBytes(draft.sizeBytes)}</span>
        )}
      </span>
      {draft.status === 'uploading' ? (
        <span className="apptrek-chat-attach__spinner" aria-hidden="true" />
      ) : null}
      {draft.status === 'error' && draft.retry ? (
        <button
          type="button"
          className="apptrek-chat-attach__retry"
          data-testid="chat-attachment-retry"
          onClick={draft.retry}
        >
          {s.retryUpload}
        </button>
      ) : null}
      <button
        type="button"
        className="apptrek-chat-attach__remove"
        aria-label={s.removeAttachment}
        title={s.removeAttachment}
        data-testid="chat-attachment-remove"
        onClick={draft.onRemove}
      >
        <IconClose size={12} />
      </button>
    </span>
  );
}

/* ---------- Композер ---------- */

interface ComposerProps {
  model: ChatModel;
  s: ChatStrings;
  inputRef: RefObject<HTMLTextAreaElement>;
}

function Composer({ model, s, inputRef }: ComposerProps) {
  const composer = model.composer;
  const value = composer?.value ?? '';
  const addressees = model.addressees ?? [];
  const currentAddressee =
    addressees.find((addressee) => addressee.id === model.addresseeId) ?? addressees[0];
  const onFiles = composer?.onFiles;
  const attachments = useMemo(() => composer?.attachments ?? [], [composer?.attachments]);
  // Маркер «только что отправляли» — после снятия pending/disabled вернём
  // фокус в поле. Без cleanup-сброса: в StrictMode эффект выполняется
  // mount → cleanup → mount, и сброс в cleanup стирал бы маркер.
  const restoreFocusRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Авто-высота (этап UX-CHAT-02): одна строка покою, до 8 строк при наборе,
  // дальше — внутренняя прокрутка. Метрики считает чистая
  // composerHeightMetrics; компактный режим учитывается сам через
  // getComputedStyle (другой line-height), без хардкода пикселей.
  const applyHeight = useCallback(() => {
    const el = inputRef.current;
    if (!el) {
      return;
    }
    // На время замера прячем скроллбар: вертикальная полоса сужает
    // клиентскую ширину и искажает scrollHeight.
    el.style.overflowY = 'hidden';
    el.style.height = 'auto';
    const styles = window.getComputedStyle(el);
    const lineHeight = Number.parseFloat(styles.lineHeight);
    const paddingTop = Number.parseFloat(styles.paddingTop);
    const paddingBottom = Number.parseFloat(styles.paddingBottom);
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
      // Раскладка недоступна (jsdom): высоту не трогаем, rows={1} даёт одну строку.
      return;
    }
    const { height, scrollable } = composerHeightMetrics(
      el.scrollHeight,
      lineHeight,
      Number.isFinite(paddingTop) ? paddingTop : 0,
      Number.isFinite(paddingBottom) ? paddingBottom : 0,
    );
    el.style.height = `${height}px`;
    el.style.overflowY = scrollable ? 'auto' : 'hidden';
  }, [inputRef]);

  // Пересчёт при наборе текста (этап A).
  useLayoutEffect(() => {
    applyHeight();
  }, [value, applyHeight]);

  // Пересчёт при смене ширины поля (этап E2, CR-03): окно, полноэкранный
  // режим, ресайз панели — длинный текст должен переразбиться на строки.
  // Сравниваем только ширину: изменение собственной высоты поля (результат
  // applyHeight) снова будит observer и зацикливает пересчёт.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) {
      return;
    }
    if (typeof ResizeObserver === 'undefined') {
      // Запасной путь без ResizeObserver (jsdom): событие окна.
      window.addEventListener('resize', applyHeight);
      return () => window.removeEventListener('resize', applyHeight);
    }
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width !== lastWidth) {
        lastWidth = width;
        applyHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [applyHeight]);

  // Возврат фокуса после отправки: на время pending поле disabled и браузер
  // снимает фокус; когда pending/disabled отпустило — возвращаем его в поле.
  useEffect(() => {
    if (!composer || composer.disabled || composer.pending) {
      return;
    }
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [composer, composer?.disabled, composer?.pending, inputRef]);

  if (!composer) {
    return null;
  }

  const requestSend = () => {
    // Пустое/пробельное значение не отправляется — защита на уровне
    // компонента, независимо от canSend адаптера. Исключение — сообщение
    // только из вложений: без текста, но с черновиком в статусе ready.
    const hasReadyAttachment = attachments.some((draft) => draft.status === 'ready');
    if (!composer.canSend || (value.trim() === '' && !hasReadyAttachment)) {
      return;
    }
    restoreFocusRef.current = true;
    composer.onSend();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!shouldSendOnKeyDown(event.nativeEvent)) {
      return;
    }
    // Enter не обходит ограничения: ни пустое значение, ни canSend=false.
    // preventDefault также не даёт вставить перенос строки.
    event.preventDefault();
    requestSend();
  };

  // Вставка изображения из буфера становится вложением; текст вставляется
  // как раньше (preventDefault только при наличии файлов-изображений).
  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!onFiles) {
      return;
    }
    const images = Array.from(event.clipboardData?.files ?? []).filter((file) =>
      file.type.startsWith('image/'),
    );
    if (images.length > 0) {
      event.preventDefault();
      onFiles(images);
    }
  };

  const disabled = Boolean(composer.disabled || composer.pending);

  // Подсказки об ограничениях вложений (этап E2, п.6): универсальная логика по
  // черновикам композера, без предметной логики чатов. Показываются только при
  // наличии черновиков — вместе со строкой вложений.
  const attachHints: string[] = [];
  if (attachments.some((draft) => draft.kind === 'image')) {
    attachHints.push(s.imagesCurrentOnlyHint);
  }
  const readyTexts = attachments.filter(
    (draft) => draft.kind === 'text' && draft.status === 'ready',
  );
  if (
    readyTexts.some((draft) => (draft.textChars ?? 0) > TEXT_PROMPT_CHARS) ||
    readyTexts.reduce((sum, draft) => sum + (draft.textChars ?? 0), 0) > MESSAGE_TEXT_CHARS
  ) {
    attachHints.push(s.longTextHint);
  }

  const pickFiles = () => {
    fileInputRef.current?.click();
  };

  return (
    <form
      className="apptrek-chat__composer"
      onSubmit={(event) => {
        event.preventDefault();
        requestSend();
      }}
    >
      {attachments.length > 0 ? (
        <div
          className="apptrek-chat-attachrow"
          data-testid="chat-attachments"
          aria-label={s.attachmentsLabel}
          title={s.attachHint}
        >
          {attachments.map((draft) => (
            <AttachmentChip key={draft.id} draft={draft} s={s} />
          ))}
        </div>
      ) : null}
      {attachHints.length > 0 ? (
        <p className="apptrek-chat__attach-hints" data-testid="chat-attach-hints">
          {attachHints.map((hint) => (
            <span key={hint} className="apptrek-chat__attach-hint">
              {hint}
            </span>
          ))}
        </p>
      ) : null}
      <textarea
        ref={inputRef}
        className="apptrek-chat__input"
        aria-label={composer.label ?? s.placeholder}
        placeholder={composer.placeholder ?? s.placeholder}
        rows={1}
        maxLength={composer.maxLength}
        value={composer.value}
        disabled={disabled}
        onChange={(event) => composer.onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        data-testid="chat-input"
      />
      <div className="apptrek-chat__composer-foot">
        <div className="apptrek-chat__composer-tools">
          {/* Кнопка «+» — первый элемент инструментов (UX-CHAT-02 этап D):
              видна только когда адаптер принимает файлы (composer.onFiles). */}
          {onFiles ? (
            <>
              <IconButton
                className="apptrek-chat__attach"
                variant="ghost"
                size="md"
                label={s.attach}
                title={s.attachHint}
                disabled={disabled}
                data-testid="chat-attach"
                onClick={pickFiles}
              >
                <IconPlus size={16} />
              </IconButton>
              {/* Скрытый, но «живой» input: не display:none, чтобы программный
                  click() открывал подборщик и тесты находили элемент. */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={FILE_INPUT_ACCEPT}
                className="apptrek-chat__file-input"
                data-testid="chat-file-input"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  if (files.length > 0) {
                    onFiles(files);
                  }
                }}
              />
            </>
          ) : null}
          {addressees.length > 0 && currentAddressee ? (
            <AddresseePicker
              addressees={addressees}
              current={currentAddressee}
              s={s}
              disabled={disabled}
              onChange={(id) => model.onAddresseeChange?.(id)}
            />
          ) : null}
          {/* Вторичные действия отправки (UX-CHAT-02 этап B): кнопки-подписи
              слева, рядом с выбором адресата. type="button" — клик не
              отправляет форму; Enter и кнопка отправки ведут как прежде. */}
          {(composer.secondaryActions ?? []).map((action) => (
            <Button
              key={action.id}
              variant="secondary"
              size="sm"
              type="button"
              data-testid={`chat-secondary-${action.id}`}
              title={action.title ?? action.label}
              disabled={disabled || action.disabled}
              pending={action.pending}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          ))}
        </div>
        {/* Микрофон — заглушка (этап UX-CHAT-02): записи и запроса разрешений
            нет. type="button" — кнопка не отправляет форму. */}
        <IconButton
          className="apptrek-chat__mic"
          variant="ghost"
          size="md"
          label={s.micHint}
          disabled
          data-testid="chat-mic"
        >
          <IconMic size={16} />
        </IconButton>
        <IconButton
          className="apptrek-chat__send"
          type="submit"
          variant="primary"
          size="md"
          label={composer.sendLabel ?? s.send}
          disabled={!composer.canSend || Boolean(composer.pending)}
          data-testid="chat-send"
        >
          <IconArrowUp size={16} />
        </IconButton>
      </div>
    </form>
  );
}

/* ---------- Корень ---------- */

export function AppTrekChat({
  model,
  mode = 'full',
  showTitle = true,
  fullscreen,
  onFullscreenChange,
  className,
  testId,
  ariaLabel,
  fullscreenLabel,
  exitFullscreenLabel,
}: AppTrekChatProps) {
  const { lang } = useI18n();
  const s = useMemo(() => chatStrings(lang), [lang]);

  const [internalFull, setInternalFull] = useState(false);
  const controlled = fullscreen !== undefined;
  const full = controlled ? Boolean(fullscreen) : internalFull;
  const setFull = useCallback(
    (value: boolean) => {
      if (!controlled) {
        setInternalFull(value);
      }
      onFullscreenChange?.(value);
    },
    [controlled, onFullscreenChange],
  );

  const modalRef = useModal(full, () => setFull(false));
  // useModal возвращает read-only ref на корень чата; связываем его в эффекте
  // (без чтения/записи ref в рендере и без небезопасных приведений типов).
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = modalRef as unknown as { current: HTMLDivElement | null };
    target.current = rootRef.current;
  });

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prevFeedRef = useRef<{ ids: string[]; height: number; anchorTop: number | null }>({
    ids: [],
    height: 0,
    anchorTop: null,
  });
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [copyState, setCopyState] = useState<{ id: string; state: CopyState } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  // Drag&drop файлов на чат (этап D): включается только когда адаптер принимает
  // файлы и ввод доступен. Счётчик dragenter/dragleave переживает вложенные
  // элементы; relatedTarget === null означает уход за пределы окна.
  const composer = model.composer;
  const chatOnFiles = composer?.onFiles;
  const attachmentsEnabled = Boolean(chatOnFiles) && !composer?.disabled;
  const dragDepth = useRef(0);
  const [dropping, setDropping] = useState(false);

  const handleDragEnter = (event: ReactDragEvent) => {
    if (!attachmentsEnabled || !dragHasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth.current += 1;
    setDropping(true);
  };

  const handleDragOver = (event: ReactDragEvent) => {
    if (!attachmentsEnabled || !dragHasFiles(event)) {
      return;
    }
    event.preventDefault();
  };

  const handleDragLeave = (event: ReactDragEvent) => {
    if (!attachmentsEnabled) {
      return;
    }
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0 || event.relatedTarget === null) {
      dragDepth.current = 0;
      setDropping(false);
    }
  };

  const handleDrop = (event: ReactDragEvent) => {
    if (!attachmentsEnabled) {
      return;
    }
    event.preventDefault();
    dragDepth.current = 0;
    setDropping(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) {
      chatOnFiles?.(files);
    }
  };

  const toggleFull = useCallback(() => setFull(!full), [full, setFull]);

  // Блокировка прокрутки страницы в полноэкранном режиме.
  useEffect(() => {
    if (!full) {
      return;
    }
    document.body.classList.add('apptrek-chat-modal');
    return () => {
      document.body.classList.remove('apptrek-chat-modal');
    };
  }, [full]);

  // Фокус в поле ввода после входа в полноэкранный режим.
  const hasComposer = Boolean(model.composer);
  useEffect(() => {
    if (full && hasComposer) {
      inputRef.current?.focus();
    }
  }, [full, hasComposer]);

  // Автоскролл и сохранение позиции чтения: различаем дозагрузку новых
  // сообщений снизу (append), подгрузку истории сверху (prepend), рост уже
  // показанных сообщений и сброс/замену ленты (смена проекта, перезагрузка).
  useLayoutEffect(() => {
    const el = bodyRef.current;
    const messages = model.messages;
    const ids = messages.map((message) => message.id);
    const prev = prevFeedRef.current;
    const kind = classifyFeedChange(prev.ids, ids);

    if (el) {
      if (kind === 'append') {
        // Пользователь у нижнего края — догоняем новое сообщение; иначе —
        // позицию чтения не трогаем, показывается кнопка перехода к последним.
        if (stickRef.current) {
          el.scrollTop = el.scrollHeight;
        }
      } else if (kind === 'prepend') {
        // История догрузилась сверху: увеличиваем scrollTop на прирост так,
        // чтобы то же сообщение осталось на том же месте экрана.
        const anchor = prev.ids.length > 0 ? prev.ids[0] : null;
        const added = el.scrollHeight - prev.height;
        if (anchor) {
          const anchorEl = findMessageElement(el, anchor);
          const top = anchorEl ? offsetTopWithin(el, anchorEl) : null;
          if (top !== null && prev.anchorTop !== null) {
            el.scrollTop += top - prev.anchorTop;
          } else if (added > 0) {
            el.scrollTop += added;
          }
        } else if (added > 0) {
          el.scrollTop += added;
        }
      } else if (kind === 'growth') {
        // Состав не изменился, но контент вырос (Markdown/шрифт): у нижнего
        // края остаёмся внизу, иначе позицию чтения не меняем.
        if (stickRef.current) {
          el.scrollTop = el.scrollHeight;
        }
      } else if (kind === 'reset') {
        // Другая переписка или сброс: прилипаем к низу.
        el.scrollTop = el.scrollHeight;
        stickRef.current = true;
        if (!atBottomRef.current) {
          setAtBottom(true);
        }
      }
      const firstId = ids.length > 0 ? ids[0] : null;
      const anchorEl = firstId ? findMessageElement(el, firstId) : null;
      prevFeedRef.current = {
        ids,
        height: el.scrollHeight,
        anchorTop: anchorEl ? offsetTopWithin(el, anchorEl) : null,
      };
      return;
    }
    prevFeedRef.current = { ids, height: prev.height, anchorTop: null };
  }, [model.messages]);

  useEffect(() => {
    // В StrictMode (dev) эффект выполняется mount → cleanup → mount: без
    // возврата true здесь mountedRef навсегда остался бы false, и отклик
    // копирования не появился бы.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimer.current !== null) {
        clearTimeout(copiedTimer.current);
        copiedTimer.current = null;
      }
    };
  }, []);

  const handleScroll = () => {
    const el = bodyRef.current;
    if (!el) {
      return;
    }
    const stick = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    stickRef.current = stick;
    atBottomRef.current = stick;
    setAtBottom(stick);
  };

  const scrollToBottom = () => {
    const el = bodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      stickRef.current = true;
      atBottomRef.current = true;
      setAtBottom(true);
    }
  };

  const handleCopy = (message: ChatMessageItem) => {
    if (copiedTimer.current !== null) {
      clearTimeout(copiedTimer.current);
      copiedTimer.current = null;
    }
    const finish = (state: CopyState) => {
      // Компонент мог размонтироваться, пока шло копирование.
      if (!mountedRef.current) {
        return;
      }
      setCopyState({ id: message.id, state });
      if (copiedTimer.current !== null) {
        clearTimeout(copiedTimer.current);
      }
      copiedTimer.current = setTimeout(() => {
        setCopyState(null);
        copiedTimer.current = null;
      }, COPIED_TIMEOUT_MS);
    };
    void copyChatText(message.body).then(
      (ok) => finish(ok ? 'copied' : 'error'),
      () => finish('error'),
    );
  };

  // Разметка ленты: дни, группировка, «последний в группе».
  const rows = useMemo(() => {
    const messages = model.messages;
    const dates = messages.map((message) => parseIso(message.createdAt));
    // Сообщение без даты относится к тому же дню, что и предыдущее.
    const dayKeys: string[] = [];
    let lastKey = dayKeyOf(null);
    for (const date of dates) {
      if (date) {
        lastKey = dayKeyOf(date);
      }
      dayKeys.push(lastKey);
    }

    const continued: boolean[] = messages.map((message, index) => {
      if (index === 0 || message.system || message.mine) {
        return false;
      }
      const prev = messages[index - 1];
      if (!prev || prev.system || prev.mine) {
        return false;
      }
      if (prev.author?.id !== message.author?.id) {
        return false;
      }
      if (dayKeys[index] !== dayKeys[index - 1]) {
        return false;
      }
      const prevDate = dates[index - 1];
      const curDate = dates[index];
      if (!prevDate || !curDate) {
        return false;
      }
      return Math.abs(curDate.getTime() - prevDate.getTime()) <= CONTINUED_WINDOW_MS;
    });

    const lastInGroup: boolean[] = messages.map((_, index) => index === messages.length - 1 || !continued[index + 1]);

    const showDay: boolean[] = messages.map((_, index) => {
      if (!dates[index]) {
        return false;
      }
      if (index === 0) {
        return true;
      }
      return dayKeys[index] !== dayKeys[index - 1];
    });

    return messages.map((message, index) => ({
      message,
      date: dates[index],
      showDay: showDay[index],
      continued: continued[index],
      lastInGroup: lastInGroup[index],
    }));
  }, [model.messages]);

  const isEmpty = model.messages.length === 0;
  const hasLoadError = Boolean(model.loadError);
  const technical = model.technical && model.technical.length > 0 ? model.technical : null;

  return (
    <div
      ref={rootRef}
      className={cx(
        'ds',
        'apptrek-chat',
        mode === 'compact' && 'apptrek-chat--compact',
        full && 'apptrek-chat--fullscreen',
        dropping && 'apptrek-chat--dropping',
        className,
      )}
      data-testid={testId}
      role={full ? 'dialog' : 'region'}
      aria-modal={full ? true : undefined}
      aria-label={ariaLabel ?? model.title}
      tabIndex={-1}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dropping ? (
        <div className="apptrek-chat__drop-overlay" data-testid="chat-drop-overlay">
          <span>{s.dropHint}</span>
        </div>
      ) : null}

      <ChatHead
        model={model}
        showTitle={showTitle}
        full={full}
        mode={mode}
        fullLabel={fullscreenLabel ?? s.fullscreen}
        exitLabel={exitFullscreenLabel ?? s.exitFullscreen}
        onToggleFull={toggleFull}
      />

      {model.notices && model.notices.length > 0 ? (
        <div className="apptrek-chat__notices">
          {model.notices.map((notice) => (
            <p
              key={notice.id}
              className={cx(
                'apptrek-chat__notice',
                notice.tone === 'warn' && 'apptrek-chat__notice--warn',
              )}
              role="note"
            >
              <IconInfo size={14} />
              {notice.text}
            </p>
          ))}
        </div>
      ) : null}

      {copyState ? (
        <span
          className="apptrek-chat__sr"
          role="status"
          aria-live="polite"
          data-testid="chat-copy-status"
        >
          {copyState.state === 'error' ? s.copyFailed : s.copied}
        </span>
      ) : null}

      <div className="apptrek-chat__body" ref={bodyRef} onScroll={handleScroll}>
        <div className="apptrek-chat__thread">
          {hasLoadError && isEmpty ? (
            <div className="apptrek-chat__load-error" role="alert">
              {model.error ? <span>{model.error}</span> : null}
              {model.onRetry ? (
                <Button size="sm" variant="secondary" onClick={model.onRetry}>
                  {s.retry}
                </Button>
              ) : null}
            </div>
          ) : null}

          {model.hasOlder && model.onLoadOlder ? (
            <Button
              className="apptrek-chat__older"
              size="sm"
              variant="ghost"
              pending={model.loadingOlder}
              disabled={model.loadingOlder}
              onClick={model.onLoadOlder}
              data-testid="chat-older"
            >
              {s.loadOlder}
            </Button>
          ) : null}

          {isEmpty && !hasLoadError ? (
            <div className="apptrek-chat__empty">
              <h3 className="apptrek-chat__empty-title">
                {model.empty?.title ?? s.emptyTitle}
              </h3>
              {model.empty?.description ? (
                <p className="apptrek-chat__empty-text">{model.empty.description}</p>
              ) : null}
            </div>
          ) : null}

          {rows.map((row) => {
            const { message } = row;
            return (
              <Fragment key={message.id}>
                {row.showDay ? (
                  <div className="apptrek-chat__day" role="separator">
                    <span>{formatChatDay(message.createdAt ?? '', lang)}</span>
                  </div>
                ) : null}
                {message.system ? (
                  <div
                    className="apptrek-chat-sys"
                    data-testid="chat-system"
                    data-message-id={message.id}
                  >
                    <ChatMarkdown content={message.body} />
                  </div>
                ) : (
                  <ChatMessageView
                    message={message}
                    mine={Boolean(message.mine)}
                    continued={row.continued}
                    lastInGroup={row.lastInGroup}
                    lang={lang}
                    s={s}
                    copyState={
                      copyState && copyState.id === message.id ? copyState.state : null
                    }
                    onCopy={handleCopy}
                    messageActions={model.messageActions}
                  />
                )}
              </Fragment>
            );
          })}
        </div>
        {!atBottom && !isEmpty ? (
          <IconButton
            className="apptrek-chat__jump"
            label={s.jumpToLatest}
            size="md"
            variant="secondary"
            onClick={scrollToBottom}
          >
            <IconArrowDown size={16} />
          </IconButton>
        ) : null}
      </div>

      <div className="apptrek-chat__bottom">
        <div className="apptrek-chat__bottom-inner">
          {model.activity && model.activity.length > 0 ? (
            <div className="apptrek-chat__activity">
              {model.activity.map((item) => (
                <ActivityRow key={item.id} item={item} />
              ))}
            </div>
          ) : null}

          {technical ? (
            <details className="apptrek-chat__technical" data-testid="chat-technical">
              <summary>{s.details}</summary>
              <DetailsList details={technical} />
            </details>
          ) : null}

          {model.error ? (
            <p className="apptrek-chat__error" role="alert">
              {model.error}
            </p>
          ) : null}

          {model.composer ? <Composer model={model} s={s} inputRef={inputRef} /> : null}

          {!model.composer && model.footerNotice ? (
            <p className="apptrek-chat__footer-note">{model.footerNotice}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
