import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { useI18n } from '../../i18n';
import { Avatar, Button, IconButton } from '../ds';
import { useModal } from '../ds/useModal';
import { cx } from '../ui/cx';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconCollapse,
  IconCopy,
  IconExpand,
  IconInfo,
  IconMore,
  IconPlay,
  IconStop,
  IconTeam,
} from '../ui/icons';
import { ChatMarkdown } from './ChatMarkdown';
import { chatStrings, type ChatLang, type ChatStrings } from './chatText';
import { formatChatDay, formatChatTime } from './markdown';
import type {
  AppTrekChatProps,
  ChatActivityItem,
  ChatAddressee,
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
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close(true);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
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

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) {
      return;
    }
    if (value === '') {
      el.style.height = '24px';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value, inputRef]);

  if (!composer) {
    return null;
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSendOnKeyDown(event.nativeEvent)) {
      event.preventDefault();
      if (composer.canSend) {
        composer.onSend();
      }
    }
  };

  const disabled = Boolean(composer.disabled || composer.pending);

  return (
    <form
      className="apptrek-chat__composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (composer.canSend) {
          composer.onSend();
        }
      }}
    >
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
        data-testid="chat-input"
      />
      <div className="apptrek-chat__composer-foot">
        <div className="apptrek-chat__composer-tools">
          {addressees.length > 0 && currentAddressee ? (
            <AddresseePicker
              addressees={addressees}
              current={currentAddressee}
              s={s}
              disabled={disabled}
              onChange={(id) => model.onAddresseeChange?.(id)}
            />
          ) : null}
        </div>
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
  const prevCountRef = useRef(0);
  const prevHeightRef = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [copyState, setCopyState] = useState<{ id: string; state: CopyState } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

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

  // Автоскролл и сохранение позиции при подгрузке старых сообщений.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    const count = model.messages.length;
    if (el) {
      if (count > prevCountRef.current) {
        if (stickRef.current) {
          el.scrollTop = el.scrollHeight;
        } else {
          const delta = el.scrollHeight - prevHeightRef.current;
          if (delta > 0) {
            el.scrollTop += delta;
          }
        }
      }
      prevHeightRef.current = el.scrollHeight;
    }
    prevCountRef.current = count;
  }, [model.messages.length]);

  useEffect(
    () => () => {
      mountedRef.current = false;
      if (copiedTimer.current !== null) {
        clearTimeout(copiedTimer.current);
        copiedTimer.current = null;
      }
    },
    [],
  );

  const handleScroll = () => {
    const el = bodyRef.current;
    if (!el) {
      return;
    }
    const stick = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    stickRef.current = stick;
    setAtBottom(stick);
  };

  const scrollToBottom = () => {
    const el = bodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      stickRef.current = true;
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
        className,
      )}
      data-testid={testId}
      role={full ? 'dialog' : 'region'}
      aria-modal={full ? true : undefined}
      aria-label={ariaLabel ?? model.title}
      tabIndex={-1}
    >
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
                  <div className="apptrek-chat-sys" data-testid="chat-system">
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
