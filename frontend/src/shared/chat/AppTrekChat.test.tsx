import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, useMemo, useState, type ReactElement } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { chatStrings } from './chatText';
import { AppTrekChat, classifyFeedChange, composerHeightMetrics, formatBytes, shouldSendOnKeyDown } from './AppTrekChat';
import type { AppTrekChatProps, ChatAttachmentDraft, ChatMessageItem, ChatModel } from './types';

// Vitest по умолчанию не подключает CSS (css: false), поэтому `?raw`/`?inline`
// приходят пустыми: читаем chat.css с диска. @types/node в проект не входит
// (новых зависимостей не вводим), поэтому модуль объявляем локально и берём
// динамическим import по переменной — как в themeInit.test.ts.
interface FsModule {
  readFileSync(path: string, encoding: 'utf8'): string;
}

const fsSpecifier: string = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsSpecifier)) as FsModule;

/** Путь к chat.css относительно этого файла (src/shared/chat). */
function chatCssSource(): string {
  const url = import.meta.url;
  let filePath = url.startsWith('file://') ? url.slice('file://'.length) : url;
  if (/^\/[A-Za-z]:\//.test(filePath)) {
    filePath = filePath.slice(1);
  }
  const dir = filePath.replace(/[\\/][^\\/]*$/, '');
  return readFileSync(`${dir}/chat.css`, 'utf8');
}

function renderChat(props: AppTrekChatProps) {
  const utils = render(
    <I18nProvider>
      <ThemeProvider>
        <AppTrekChat testId="chat" {...props} />
      </ThemeProvider>
    </I18nProvider>,
  );
  return { ...utils, root: screen.getByTestId('chat') };
}

/** Тот же чат, но внутри StrictMode — как в dev-сборке (src/main.tsx). */
function renderChatStrict(props: AppTrekChatProps) {
  const utils = render(
    <StrictMode>
      <I18nProvider>
        <ThemeProvider>
          <AppTrekChat testId="chat" {...props} />
        </ThemeProvider>
      </I18nProvider>
    </StrictMode>,
  );
  return { ...utils, root: screen.getByTestId('chat') };
}

/** Рендер произвольного узла в тех же провайдерах, что и renderChat. */
function renderNode(node: ReactElement) {
  return render(
    <I18nProvider>
      <ThemeProvider>{node}</ThemeProvider>
    </I18nProvider>,
  );
}

/** То же, но в StrictMode — для проверки refs-флагов композера. */
function renderNodeStrict(node: ReactElement) {
  return render(
    <StrictMode>
      <I18nProvider>
        <ThemeProvider>{node}</ThemeProvider>
      </I18nProvider>
    </StrictMode>,
  );
}

/** Контролируемый композер: черновик живёт в состоянии-родителе, как в адаптерах. */
function DraftHarness(props: { draft?: string; canSend?: boolean; onSend: (value: string) => void }) {
  const [draft, setDraft] = useState(props.draft ?? 'Заметка');
  const model = useMemo(
    () =>
      baseModel({
        composer: {
          value: draft,
          onChange: setDraft,
          onSend: () => props.onSend(draft),
          canSend: props.canSend ?? true,
        },
      }),
    [draft, props.canSend, props.onSend],
  );
  return <AppTrekChat testId="chat" model={model} />;
}

/**
 * Композер с отправкой через pending: Enter включает pending (поле disabled),
 * кнопка-хозяин снимает его. Моделирует браузер: disabled-поле теряет фокус.
 */
function PendingHarness() {
  const [draft, setDraft] = useState('Черновик');
  const [pending, setPending] = useState(false);
  const model = useMemo(
    () =>
      baseModel({
        composer: {
          value: draft,
          onChange: setDraft,
          onSend: () => setPending(true),
          canSend: true,
          pending,
        },
      }),
    [draft, pending],
  );
  return (
    <>
      <AppTrekChat testId="chat" model={model} />
      <button type="button" onClick={() => setPending(false)}>
        Завершить отправку
      </button>
    </>
  );
}

/**
 * Композер с вложениями: черновики и приёмник файлов живут в состоянии-родителе,
 * как в адаптерах стратегического чата (этап UX-CHAT-02 D).
 */
function AttachmentHarness(props: {
  drafts?: ChatAttachmentDraft[];
  canSend?: boolean;
  onSend?: () => void;
  onFiles?: (files: File[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const model = useMemo(
    () =>
      baseModel({
        composer: {
          value: draft,
          onChange: setDraft,
          onSend: props.onSend ?? (() => undefined),
          canSend: props.canSend ?? true,
          attachments: props.drafts,
          onFiles: props.onFiles,
        },
      }),
    [draft, props.drafts, props.canSend, props.onSend, props.onFiles],
  );
  return <AppTrekChat testId="chat" model={model} />;
}

const colleague = {
  id: 'advisor',
  name: 'Технический советник',
  role: 'Технический советник',
  portrait: '/portraits/p03.webp',
  kind: 'colleague' as const,
};

function baseModel(overrides: Partial<ChatModel> = {}): ChatModel {
  return {
    title: 'Стратегическая сессия',
    participants: [
      { id: 'lead', name: 'Менеджер проекта', role: 'Менеджер проекта', portrait: '/portraits/p02.webp' },
      { id: 'advisor', name: 'Технический советник', role: 'Технический советник', portrait: '/portraits/p03.webp' },
    ],
    messages: [],
    ...overrides,
  };
}

/* ---------- Геометрия прокрутки для jsdom (CR-02) ---------- */

const rowHeights = new Map<string, number>();

function messageAt(id: string, order: number, height = 60): ChatMessageItem {
  rowHeights.set(id, height);
  return {
    id,
    author: colleague,
    body: `Сообщение ${id}`,
    createdAt: new Date(2026, 11, 30, 10, 0, order).toISOString(),
  };
}

function setRowHeight(id: string, height: number) {
  rowHeights.set(id, height);
}

/**
 * jsdom не считает раскладку: подменяем scrollHeight/clientHeight/scrollTop
 * у контейнера прокрутки и геометрию сообщений (getBoundingClientRect +
 * offsetTop), чтобы проверить алгебру сохранения позиции чтения. Всё живёт
 * только на время теста (restore() в finally).
 */
function installScrollHarness(options: { clientHeight: number; rowHeight?: number }) {
  const clientHeight = options.clientHeight;
  const defaultRow = options.rowHeight ?? 60;
  const proto = HTMLElement.prototype;
  const originalScrollHeight = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
  const originalClientHeight = Object.getOwnPropertyDescriptor(proto, 'clientHeight');
  const originalScrollTop = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
  const originalRect = proto.getBoundingClientRect;
  const originalOffsetTop = Object.getOwnPropertyDescriptor(proto, 'offsetTop');
  const originalOffsetParent = Object.getOwnPropertyDescriptor(proto, 'offsetParent');
  const scrollTops = new WeakMap<HTMLElement, number>();

  const isScroller = (node: HTMLElement) => node.classList.contains('apptrek-chat__body');
  const rowElements = (node: HTMLElement) => Array.from(node.querySelectorAll<HTMLElement>('[data-message-id]'));
  const heightOf = (node: HTMLElement) => rowHeights.get(node.getAttribute('data-message-id') ?? '') ?? defaultRow;
  const scrollerOf = (node: HTMLElement) => node.closest('.apptrek-chat__body') as HTMLElement | null;
  /** Смещение строки внутри колонки `.apptrek-chat__thread` = сумма высот предыдущих строк. */
  const offsetInThread = (node: HTMLElement): number => {
    const thread = node.closest('.apptrek-chat__thread') as HTMLElement | null;
    if (!thread) {
      return 0;
    }
    let offset = 0;
    for (const row of rowElements(thread)) {
      if (row === node) {
        return offset;
      }
      offset += heightOf(row);
    }
    return offset;
  };

  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!isScroller(this)) {
        return 0;
      }
      let total = 0;
      for (const row of rowElements(this)) {
        total += heightOf(row);
      }
      return Math.max(total, clientHeight);
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? clientHeight : 0;
    },
  });
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  Object.defineProperty(proto, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-message-id')) {
        return offsetInThread(this);
      }
      // Колонка — координатное начало для рядов: её смещение нулевое.
      return 0;
    },
  });
  Object.defineProperty(proto, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      // В jsdom offsetParent всегда null; для рядов и колонки отдаём их родителя,
      // чтобы app поднимался по offsetTop до контейнера прокрутки.
      if (this.hasAttribute('data-message-id') || this.classList.contains('apptrek-chat__thread')) {
        return this.parentElement;
      }
      return null;
    },
  });
  proto.getBoundingClientRect = function rect(this: HTMLElement) {
    const make = (top: number, height: number) =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: 100,
        width: 100,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    if (isScroller(this)) {
      return make(0, clientHeight);
    }
    if (this.hasAttribute('data-message-id')) {
      const scroller = scrollerOf(this);
      const top = offsetInThread(this) - (scroller ? scrollTops.get(scroller) ?? 0 : 0);
      return make(top, heightOf(this));
    }
    if (this === document.documentElement || this.tagName === 'BODY') {
      return make(0, clientHeight);
    }
    return make(0, 0);
  };

  return {
    restore() {
      if (originalScrollHeight) Object.defineProperty(proto, 'scrollHeight', originalScrollHeight);
      if (originalClientHeight) Object.defineProperty(proto, 'clientHeight', originalClientHeight);
      if (originalScrollTop) Object.defineProperty(proto, 'scrollTop', originalScrollTop);
      if (originalOffsetTop) Object.defineProperty(proto, 'offsetTop', originalOffsetTop);
      if (originalOffsetParent) Object.defineProperty(proto, 'offsetParent', originalOffsetParent);
      proto.getBoundingClientRect = originalRect;
      rowHeights.clear();
    },
  };
}

/** Верх сообщения в координатах вьюпорта: реальный getBoundingClientRect. */
function elementViewportTop(container: HTMLElement, id: string): number {
  const node = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(
    (item) => item.getAttribute('data-message-id') === id,
  );
  if (!node) {
    throw new Error(`сообщение ${id} не найдено`);
  }
  return node.getBoundingClientRect().top;
}

beforeEach(() => {
  localStorage.clear();
  document.body.classList.remove('apptrek-chat-modal');
});

describe('AppTrekChat', () => {
  it('1. renders a collective chat with participants and messages', () => {
    renderChat({
      model: baseModel({
        messages: [
          {
            id: 'm1',
            author: colleague,
            body: 'Ответ коллеги с текстом',
            createdAt: new Date(2026, 11, 30, 10, 0).toISOString(),
          },
          {
            id: 'm2',
            body: 'Моё сообщение',
            mine: true,
            createdAt: new Date(2026, 11, 30, 10, 1).toISOString(),
          },
        ],
      }),
    });

    const leadBadge = screen.getByTestId('chat-participant-lead');
    const advisorBadge = screen.getByTestId('chat-participant-advisor');
    expect(leadBadge.querySelector('img')).toHaveAttribute('src', '/portraits/p02.webp');
    expect(advisorBadge.querySelector('img')).toHaveAttribute('src', '/portraits/p03.webp');
    expect(leadBadge).toHaveTextContent('Менеджер проекта');
    expect(advisorBadge).toHaveTextContent('Технический советник');

    const mine = screen.getByTestId('chat-message-m2');
    expect(mine).toHaveAttribute('data-mine', 'true');
    expect(mine).toHaveClass('apptrek-chat-msg--mine');

    const theirs = screen.getByTestId('chat-message-m1');
    const meta = theirs.querySelector('.apptrek-chat-msg__meta');
    expect(meta).toHaveTextContent('Технический советник');
    expect(theirs.querySelector('img')).toHaveAttribute('src', '/portraits/p03.webp');
    expect(theirs).toHaveTextContent('Ответ коллеги с текстом');
  });

  it('2. groups consecutive messages and adds day separators', () => {
    const today = new Date();
    today.setHours(10, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const dayOne = yesterday.toISOString();
    const dayTwo = today.toISOString();
    renderChat({
      model: baseModel({
        messages: [
          { id: 'a1', author: colleague, body: 'Первое', createdAt: dayOne },
          { id: 'a2', author: colleague, body: 'Второе', createdAt: new Date(yesterday.getTime() + 60000).toISOString() },
          { id: 'a3', author: colleague, body: 'На следующий день', createdAt: dayTwo },
        ],
      }),
    });

    const second = screen.getByTestId('chat-message-a2');
    expect(second).toHaveClass('apptrek-chat-msg--continued');
    expect(second.querySelector('.apptrek-chat-msg__meta')).toBeNull();
    expect(screen.getByTestId('chat-message-a1')).not.toHaveClass('apptrek-chat-msg--continued');

    const separators = screen.getAllByRole('separator');
    expect(separators).toHaveLength(2);
    expect(separators[0]).toHaveTextContent('Вчера');
    expect(separators[1]).toHaveTextContent('Сегодня');

    const third = screen.getByTestId('chat-message-a3');
    expect(third).not.toHaveClass('apptrek-chat-msg--continued');
    expect(third.querySelector('.apptrek-chat-msg__meta')).not.toBeNull();
  });

  it('3. renders markdown in a colleague message', () => {
    renderChat({
      model: baseModel({
        messages: [
          {
            id: 'md',
            author: colleague,
            body: '## Подзаголовок\n\n- пункт один\n- пункт два\n\n| Колонка | Значение |\n| --- | --- |\n| A | 1 |\n\n```ts\nconst x = 1;\n```',
          },
        ],
      }),
    });
    const article = screen.getByTestId('chat-message-md');
    expect(within(article).getByRole('heading', { level: 4 })).toHaveTextContent('Подзаголовок');
    expect(article.querySelector('ul')).not.toBeNull();
    expect(article.querySelector('table')).not.toBeNull();
    expect(article.querySelector('pre code')).toHaveTextContent('const x = 1;');
  });

  it('4. copies the message body and returns to initial label', async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    renderChat({
      model: baseModel({
        messages: [{ id: 'c1', author: colleague, body: 'Текст ответа' }],
      }),
    });
    expect(navigator.clipboard.writeText).toBe(writeText);

    const copyBtn = screen.getByRole('button', { name: 'Скопировать ответ' });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith('Текст ответа');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument(),
    );
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Скопировать ответ' })).toBeInTheDocument(),
      { timeout: 4000 },
    );
  });

  it('5. renders message details under <details> only when present', () => {
    renderChat({
      model: baseModel({
        messages: [
          {
            id: 'd1',
            author: colleague,
            body: 'С деталями',
            details: [
              { label: 'Токены', value: '1200' },
              { label: 'Модель', value: 'gpt' },
            ],
          },
          { id: 'd2', author: colleague, body: 'Без деталей' },
        ],
      }),
    });

    const withDetails = screen.getByTestId('chat-message-d1');
    const details = withDetails.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).toHaveTextContent('Детали');
    expect(details).toHaveTextContent('Токены');
    expect(details).toHaveTextContent('1200');
    expect(screen.getByTestId('chat-message-d2').querySelector('details')).toBeNull();
  });

  it('6. addressee picker opens, selects available, ignores disabled and closes on Escape', async () => {
    const onAddresseeChange = vi.fn();
    const model = baseModel({
      addressees: [
        { id: 'lead', label: 'Менеджер проекта', available: true },
        { id: 'advisor', label: 'Технический советник', available: false, reason: 'Недоступен' },
        { id: 'all', label: 'Всем', available: true },
      ],
      addresseeId: 'lead',
      onAddresseeChange,
      composer: {
        value: 'Привет',
        onChange: () => undefined,
        onSend: () => undefined,
        canSend: true,
      },
    });
    const user = userEvent.setup();
    renderChat({ model });

    const toggle = screen.getByRole('button', { name: /Кому/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('group', { name: 'Кому адресовать сообщение' })).toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('group', { name: 'Кому адресовать сообщение' });
    expect(menu).toBeInTheDocument();

    const disabled = within(menu).getByRole('button', { name: /Технический советник/ });
    expect(disabled).toBeDisabled();
    await user.click(disabled);
    expect(onAddresseeChange).not.toHaveBeenCalled();

    const all = within(menu).getByRole('button', { name: /Всем/ });
    await user.click(all);
    expect(onAddresseeChange).toHaveBeenCalledWith('all');
    expect(screen.queryByRole('group', { name: 'Кому адресовать сообщение' })).toBeNull();

    await user.click(toggle);
    expect(screen.getByRole('group', { name: 'Кому адресовать сообщение' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Кому адресовать сообщение' })).toBeNull();
  });

  it('7. Enter sends when canSend, Shift+Enter does not; shouldSendOnKeyDown unit checks', () => {
    const onSend = vi.fn();
    renderChat({
      model: baseModel({
        composer: { value: 'Текст', onChange: () => undefined, onSend, canSend: true },
      }),
    });
    const input = screen.getByTestId('chat-input');
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    const base = {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
      repeat: false,
    };
    expect(shouldSendOnKeyDown(base)).toBe(true);
    expect(shouldSendOnKeyDown({ ...base, isComposing: true })).toBe(false);
    expect(shouldSendOnKeyDown({ ...base, keyCode: 229 })).toBe(false);
    expect(shouldSendOnKeyDown({ ...base, repeat: true })).toBe(false);
    expect(shouldSendOnKeyDown({ ...base, ctrlKey: true })).toBe(false);
    expect(shouldSendOnKeyDown({ ...base, shiftKey: true })).toBe(false);
    expect(shouldSendOnKeyDown({ ...base, key: 'a' })).toBe(false);
  });

  it('8. renders model.error verbatim in an alert', () => {
    renderChat({
      model: baseModel({
        messages: [{ id: 'e1', author: colleague, body: 'Привет' }],
        error: 'Ошибка отправки',
      }),
    });
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('Ошибка отправки');
    expect(alerts[0].textContent).toBe('Ошибка отправки');
  });

  it('9. renders activity with dots, reason, action and technical details', async () => {
    const onStop = vi.fn();
    renderChat({
      model: baseModel({
        messages: [{ id: 'a1', author: colleague, body: 'Привет' }],
        activity: [
          {
            id: 'turn1',
            label: 'Технический советник · Готовит ответ',
            reason: 'Думает',
            busy: true,
            tone: 'progress',
            actions: [{ id: 'stop', label: 'Остановить', onClick: onStop, icon: 'stop' }],
          },
        ],
        technical: [{ label: 'Токены', value: '42' }],
      }),
    });

    const row = screen.getByTestId('chat-activity-turn1');
    expect(row.querySelectorAll('.apptrek-chat-turn__dots i')).toHaveLength(3);
    expect(row).toHaveTextContent('Технический советник · Готовит ответ');
    expect(row).toHaveTextContent('Думает');
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Остановить' }));
    expect(onStop).toHaveBeenCalledTimes(1);

    const technical = screen.getByTestId('chat-technical');
    expect(technical.tagName).toBe('DETAILS');
    expect(technical).toHaveTextContent('Токены');
    expect(technical).toHaveTextContent('42');
  });

  it('10. fullscreen toggles class, role, aria-modal; Escape exits; labels change', () => {
    const { root } = renderChat({
      model: baseModel(),
      fullscreenLabel: 'Развернуть чат',
      exitFullscreenLabel: 'Свернуть чат',
    });

    expect(root).toHaveAttribute('role', 'region');
    expect(root).not.toHaveClass('apptrek-chat--fullscreen');

    const btn = screen.getByTestId('chat-fullscreen');
    expect(btn).toHaveAttribute('aria-label', 'Развернуть чат');
    fireEvent.click(btn);
    expect(root).toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'dialog');
    expect(root).toHaveAttribute('aria-modal', 'true');
    expect(document.body).toHaveClass('apptrek-chat-modal');
    expect(screen.getByTestId('chat-fullscreen')).toHaveAttribute('aria-label', 'Свернуть чат');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(root).not.toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'region');
    expect(root).not.toHaveAttribute('aria-modal');
    expect(document.body).not.toHaveClass('apptrek-chat-modal');
  });

  it('11. compact mode adds class and hides fullscreen button', () => {
    const { root } = renderChat({ model: baseModel(), mode: 'compact' });
    expect(root).toHaveClass('apptrek-chat--compact');
    expect(screen.queryByTestId('chat-fullscreen')).toBeNull();
  });

  it('12. empty history shows empty state and older button; load error shows retry', async () => {
    const onLoadOlder = vi.fn();
    const { unmount } = renderChat({
      model: baseModel({
        messages: [],
        hasOlder: true,
        onLoadOlder,
        empty: { title: 'Пока пусто', description: 'Напишите первым' },
      }),
    });
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('Пока пусто');
    expect(screen.getByText('Напишите первым')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByTestId('chat-older'));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    unmount();

    const onRetry = vi.fn();
    renderChat({
      model: baseModel({
        messages: [],
        loadError: true,
        error: 'Не удалось загрузить',
        onRetry,
      }),
    });
    const alert = screen.getAllByText('Не удалось загрузить').find((node) =>
      node.closest('[role="alert"]'),
    );
    expect(alert).toBeDefined();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Повторить' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps timers clean on unmount after copying', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const { unmount } = renderChat({
      model: baseModel({ messages: [{ id: 'u1', author: colleague, body: 'Текст' }] }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    act(() => unmount());
  });

  it('79. без Clipboard API копирует запасным путём (execCommand) и сообщает «Скопировано»', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });
    let selected = '';
    let fallbackEl: HTMLTextAreaElement | null = null;
    const execCommand = vi.fn((command: string) => {
      // Запасная textarea — последняя в body и вне потока (скрыта).
      const areas = Array.from(document.body.querySelectorAll('textarea')).filter(
        (area) => !area.classList.contains('apptrek-chat__input'),
      );
      const fallback = areas[areas.length - 1] as HTMLTextAreaElement | undefined;
      if (fallback) {
        fallbackEl = fallback;
        selected = fallback.value;
        expect(fallback.readOnly).toBe(true);
        expect(fallback.style.opacity).toBe('0');
        expect(fallback.style.position).toBe('fixed');
      }
      return command === 'copy';
    });
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChat({
        model: baseModel({ messages: [{ id: 'h1', author: colleague, body: 'Тело по HTTP' }] }),
      });
      const copyBtn = screen.getByRole('button', { name: 'Скопировать ответ' });
      fireEvent.click(copyBtn);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument(),
      );
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(selected).toBe('Тело по HTTP');
      // Временная textarea удалена из документа.
      expect(fallbackEl).not.toBeNull();
      expect(fallbackEl!.isConnected).toBe(false);
      // По таймеру состояние возвращается к исходному.
      await waitFor(
        () => expect(screen.getByRole('button', { name: 'Скопировать ответ' })).toBeInTheDocument(),
        { timeout: 4000 },
      );
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('80. отклонённый writeText уходит в запасной путь и заканчивается «Скопировано»', async () => {
    const writeText = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => true);
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChat({
        model: baseModel({ messages: [{ id: 'h2', author: colleague, body: 'Отклонённый буфер' }] }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument(),
      );
      expect(writeText).toHaveBeenCalledWith('Отклонённый буфер');
      expect(execCommand).toHaveBeenCalledWith('copy');
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('81. при отказе и Clipboard API, и execCommand — видимая ошибка и сброс по таймеру', async () => {
    const writeText = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChat({
        model: baseModel({ messages: [{ id: 'h3', author: colleague, body: 'Не скопируется' }] }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Не удалось скопировать' })).toBeInTheDocument(),
      );
      // Ошибка доступна: озвучивается через role=status.
      expect(screen.getByRole('status')).toHaveTextContent('Не удалось скопировать');
      // Никакого молчания: кнопка вернулась к исходному имени по таймеру.
      await waitFor(
        () => expect(screen.getByRole('button', { name: 'Скопировать ответ' })).toBeInTheDocument(),
        { timeout: 4000 },
      );
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('82. успешный writeText не трогает запасной путь (регрессия)', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => {
      throw new Error('запасной путь не должен вызываться');
    });
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChat({
        model: baseModel({ messages: [{ id: 'h4', author: colleague, body: 'Обычный буфер' }] }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument(),
      );
      expect(writeText).toHaveBeenCalledWith('Обычный буфер');
      expect(execCommand).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('83. классифицирует изменение ленты по идентификаторам', () => {
    expect(classifyFeedChange([], ['a'])).toBe('reset');
    expect(classifyFeedChange(['a', 'b'], ['a', 'b', 'c'])).toBe('append');
    expect(classifyFeedChange(['a', 'b'], ['x', 'y', 'a', 'b'])).toBe('prepend');
    expect(classifyFeedChange(['a', 'b'], ['a', 'b'])).toBe('growth');
    expect(classifyFeedChange(['a', 'b'], ['b'])).toBe('reset');
    expect(classifyFeedChange(['a', 'b'], ['c', 'd', 'e'])).toBe('reset');
    expect(classifyFeedChange(['a', 'b'], ['b', 'a', 'c'])).toBe('reset');
    expect(classifyFeedChange(['a', 'b'], [])).toBe('reset');
  });

  it('84. append у нижнего края прокручивает к новому сообщению, при чтении истории не двигает', async () => {
    const harness = installScrollHarness({ clientHeight: 300, rowHeight: 100 });
    try {
      const first = [messageAt('a1', 0, 400), messageAt('a2', 1, 400)];
      const { rerender } = renderChat({
        model: baseModel({ messages: first }),
      });
      const body = screen.getByTestId('chat').querySelector('.apptrek-chat__body') as HTMLDivElement;
      // Прокрутка вниз: пользователь у нижнего края.
      body.scrollTop = body.scrollHeight - body.clientHeight;
      fireEvent.scroll(body);
      await act(async () => {});

      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat
              testId="chat"
              model={baseModel({ messages: [...first, messageAt('a3', 2)] })}
            />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(body.scrollHeight);
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(0);

      // Пользователь читает историю: далеко от нижнего края.
      body.scrollTop = 120;
      fireEvent.scroll(body);
      await act(async () => {});
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);

      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat
              testId="chat"
              model={baseModel({
                messages: [...first, messageAt('a3', 2), messageAt('a4', 3)],
              })}
            />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      // Позиция чтения сохранена, кнопка перехода к последним остаётся.
      expect(body.scrollTop).toBe(120);
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);
    } finally {
      harness.restore();
    }
  });

  it('85. prepend сохраняет позицию чтения: scrollTop растёт на прирост высоты сверху', async () => {
    const harness = installScrollHarness({ clientHeight: 300, rowHeight: 100 });
    try {
      const initial = [messageAt('m1', 0, 400), messageAt('m2', 1, 400), messageAt('m3', 2, 400)];
      const { rerender } = renderChat({ model: baseModel({ messages: initial }) });
      const body = screen.getByTestId('chat').querySelector('.apptrek-chat__body') as HTMLDivElement;
      body.scrollTop = 200;
      fireEvent.scroll(body);
      await act(async () => {});
      const before = body.scrollTop;
      const beforeHeight = body.scrollHeight;
      const beforeAnchor = elementViewportTop(body, 'm1');

      const older = [messageAt('m0', -1, 400), messageAt('m00', -2, 400)];
      const next = [...older, ...initial];
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat testId="chat" model={baseModel({ messages: next })} />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      const addedHeight = body.scrollHeight - beforeHeight;
      expect(addedHeight).toBeGreaterThan(0);
      // Якорь — прежнее первое сообщение: его верх остался на том же месте экрана.
      expect(elementViewportTop(body, 'm1')).toBe(beforeAnchor);
      expect(body.scrollTop).toBe(before + addedHeight);
    } finally {
      harness.restore();
    }
  });

  it('86. рост высоты без смены состава: у нижнего края остаёмся внизу, иначе позиция прежняя', async () => {
    const harness = installScrollHarness({ clientHeight: 300, rowHeight: 100 });
    try {
      const messages = [messageAt('g1', 0, 200), messageAt('g2', 1, 200)];
      const { rerender } = renderChat({ model: baseModel({ messages }) });
      const body = screen.getByTestId('chat').querySelector('.apptrek-chat__body') as HTMLDivElement;
      body.scrollTop = body.scrollHeight - body.clientHeight;
      fireEvent.scroll(body);
      await act(async () => {});
      // Контент вырос (догрузился Markdown), состав прежний.
      setRowHeight('g2', 420);
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat testId="chat" model={baseModel({ messages: [...messages] })} />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(body.scrollHeight);

      // Теперь читаем историю — рост контента не должен двигать прокрутку.
      body.scrollTop = 50;
      fireEvent.scroll(body);
      await act(async () => {});
      setRowHeight('g1', 380);
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat testId="chat" model={baseModel({ messages: [...messages] })} />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(50);
    } finally {
      harness.restore();
    }
  });

  it('87. сброс/замена ленты прилипает к низу; длинная переписка (100+ сообщений)', async () => {
    const harness = installScrollHarness({ clientHeight: 300, rowHeight: 100 });
    try {
      const initial = [messageAt('r1', 0, 200), messageAt('r2', 1, 200), messageAt('r3', 2, 200)];
      const { rerender } = renderChat({ model: baseModel({ messages: initial }) });
      const body = screen.getByTestId('chat').querySelector('.apptrek-chat__body') as HTMLDivElement;
      body.scrollTop = 40;
      fireEvent.scroll(body);
      await act(async () => {});
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);

      // Замена переписки (другой проект): все id новые.
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat
              testId="chat"
              model={baseModel({ messages: [messageAt('p1', 0), messageAt('p2', 1)] })}
            />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(body.scrollHeight);
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(0);

      // Длинная переписка: подгружаем 50 старых сверху, затем новые снизу.
      const long = Array.from({ length: 60 }, (_, index) => messageAt(`l${index}`, index));
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat testId="chat" model={baseModel({ messages: long })} />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      body.scrollTop = 1500;
      fireEvent.scroll(body);
      await act(async () => {});
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);
      const beforeTop = body.scrollTop;
      const beforeAnchor = elementViewportTop(body, 'l0');

      const older = Array.from({ length: 50 }, (_, index) => messageAt(`o${index}`, index - 50));
      const withOlder = [...older, ...long];
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat testId="chat" model={baseModel({ messages: withOlder })} />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      // Прежнее первое сообщение осталось на месте на экране.
      expect(elementViewportTop(body, 'l0')).toBe(beforeAnchor);
      expect(body.scrollTop).toBeGreaterThan(beforeTop);

      // Пришли новые сообщения снизу, а пользователь читает историю — позиция не меняется.
      body.scrollTop = 700;
      fireEvent.scroll(body);
      await act(async () => {});
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);
      const readingTop = body.scrollTop;
      rerender(
        <I18nProvider>
          <ThemeProvider>
            <AppTrekChat
              testId="chat"
              model={baseModel({
                messages: [...withOlder, messageAt('n1', 100), messageAt('n2', 101)],
              })}
            />
          </ThemeProvider>
        </I18nProvider>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(readingTop);
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);
    } finally {
      harness.restore();
    }
  });

  it('88. Escape при открытом меню адресатов в полноэкранном режиме закрывает только меню', async () => {
    const onAddresseeChange = vi.fn();
    const user = userEvent.setup();
    const { root } = renderChat({
      model: baseModel({
        addressees: [
          { id: 'lead', label: 'Менеджер проекта', available: true },
          { id: 'all', label: 'Всем', available: true },
        ],
        addresseeId: 'lead',
        onAddresseeChange,
        composer: {
          value: 'Привет',
          onChange: () => undefined,
          onSend: () => undefined,
          canSend: true,
        },
      }),
    });

    await user.click(screen.getByTestId('chat-fullscreen'));
    expect(root).toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'dialog');

    const toggle = screen.getByRole('button', { name: /Кому/ });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('group', { name: 'Кому адресовать сообщение' })).toBeInTheDocument();

    // Первое нажатие: меню закрывается, полноэкранный режим остаётся, фокус на кнопке-переключателе.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Кому адресовать сообщение' })).toBeNull();
    expect(root).toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'dialog');
    expect(toggle).toHaveFocus();

    // Второе нажатие: выходим из полноэкранного режима.
    await user.keyboard('{Escape}');
    expect(root).not.toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'region');
    expect(document.body).not.toHaveClass('apptrek-chat-modal');
  });

  it('89. Escape без открытого меню сразу закрывает полноэкранный режим', async () => {
    const user = userEvent.setup();
    const { root } = renderChat({
      model: baseModel({
        addressees: [{ id: 'lead', label: 'Менеджер проекта', available: true }],
        addresseeId: 'lead',
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: () => undefined,
          canSend: false,
        },
      }),
    });
    await user.click(screen.getByTestId('chat-fullscreen'));
    expect(root).toHaveClass('apptrek-chat--fullscreen');

    await user.keyboard('{Escape}');
    expect(root).not.toHaveClass('apptrek-chat--fullscreen');
    expect(root).toHaveAttribute('role', 'region');
  });

  it('90. Escape закрывает меню адресатов вне полноэкранного режима и возвращает фокус', async () => {
    const user = userEvent.setup();
    renderChat({
      model: baseModel({
        addressees: [
          { id: 'lead', label: 'Менеджер проекта', available: true },
          { id: 'all', label: 'Всем', available: true },
        ],
        addresseeId: 'lead',
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: () => undefined,
          canSend: false,
        },
      }),
    });
    const toggle = screen.getByRole('button', { name: /Кому/ });
    await user.click(toggle);
    const menu = screen.getByRole('group', { name: 'Кому адресовать сообщение' });
    expect(within(menu).getByRole('button', { name: /Менеджер проекта/ })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Кому адресовать сообщение' })).toBeNull();
    expect(toggle).toHaveFocus();
  });

  it('78. гасит собственную обводку поля чата селектором сильнее `.ds :focus-visible`', () => {
    renderChat({
      model: baseModel({ composer: { value: '', onChange: vi.fn(), onSend: vi.fn(), canSend: false, pending: false, label: 'Сообщение' } }),
    });
    const input = screen.getByTestId('chat-input');
    expect(input).toHaveClass('apptrek-chat__input');
    expect(input.closest('.apptrek-chat__composer')).not.toBeNull();
    // Разметка: поле лежит внутри корня чата с классом `.ds` — именно по нему
    // работает префикс `.ds `. Если `.ds` с корня уберут, тест упадёт.
    expect(input.closest('.ds')).not.toBeNull();
    expect(screen.getByTestId('chat')).toHaveClass('ds');

    // В JSDOM стили из chat.css не применяются, поэтому считаем специфичность
    // по тексту правил — так же, как её считает браузер.
    const css = chatCssSource().replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((match) => ({ selectors: match[1].split(',').map((s) => s.trim()), body: match[2] }));

    // Специфичность (a,b,c): классы+псевдоклассы+атрибуты → b, элементы → c.
    const specificity = (selector: string): [number, number, number] => {
      const b = (selector.match(/\[[^\]]*\]/g)?.length ?? 0)
        + (selector.match(/[.:#][\w-]+/g)?.length ?? 0);
      const c = selector
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/[.:#][\w-]+/g, ' ')
        .split(/\s+|>/).filter((part) => part && part !== '*').length;
      return [0, b, c];
    };
    const outranks = (selector: string, baseline: string): boolean => {
      const [a1, b1, c1] = specificity(selector);
      const [a2, b2, c2] = specificity(baseline);
      if (a1 !== a2) return a1 > a2;
      if (b1 !== b2) return b1 > b2;
      return c1 > c2;
    };

    // Базовая линия — самое сильное чужое правило, красящее фокус:
    // `.ds :focus-visible` из design-system.css (0,2,0). Простое
    // `.apptrek-chat__input:focus-visible` тоже (0,2,0) и проигрывает ему
    // порядком подключения — именно поэтому нужен префикс `.ds`.
    const baseline = '.ds :focus-visible';
    const fieldRule = rules.find((rule) => rule.selectors
      .some((sel) => /outline\s*:\s*none/.test(rule.body) && sel.includes('.apptrek-chat__input:focus-visible')));
    expect(fieldRule).toBeDefined();
    const focusVisibleSelector = fieldRule!.selectors
      .find((sel) => sel.includes('.apptrek-chat__input:focus-visible'))!;
    expect(outranks(focusVisibleSelector, baseline)).toBe(true);
    expect(specificity(focusVisibleSelector)).toEqual([0, 3, 0]);
    expect(specificity(baseline)).toEqual([0, 2, 0]);

    // :focus — на всякий случай, тоже с префиксом `.ds` и выше базовой линии.
    const focusSelector = fieldRule!.selectors
      .find((sel) => sel.endsWith('.apptrek-chat__input:focus'));
    expect(focusSelector).toBeDefined();
    expect(outranks(focusSelector!, baseline)).toBe(true);
    // На корне чата должен реально матчиться именно префикс `.ds`.
    expect(specificity('.ds .apptrek-chat__input:focus-visible')).toEqual(
      specificity(focusVisibleSelector),
    );

    // Акцентная рамка композера остаётся на :focus-within.
    expect(css).toMatch(/\.apptrek-chat__composer:focus-within\s*\{[^}]*border-color\s*:\s*var\(--accent\)/);
    // Ни одно правило chat.css не гасит обводку для всего чата/кнопок.
    const broad = rules.filter((rule) => /outline\s*:\s*none/.test(rule.body)
      && rule.selectors.some((sel) => !/\.apptrek-chat__input/.test(sel)));
    expect(broad).toHaveLength(0);
  });

  it('StrictMode: execCommand-путь копирования показывает «Скопировано» и в aria-label кнопки', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = vi.fn(() => true);
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChatStrict({
        model: baseModel({ messages: [{ id: 's1', author: colleague, body: 'Текст под StrictMode' }] }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
      await waitFor(() =>
        expect(screen.getByTestId('chat-copy-status')).toHaveTextContent('Скопировано'),
      );
      expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument();
      expect(execCommand).toHaveBeenCalledWith('copy');
      await waitFor(
        () => expect(screen.getByRole('button', { name: 'Скопировать ответ' })).toBeInTheDocument(),
        { timeout: 4000 },
      );
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('StrictMode: отказ обоих путей копирования показывает «Не удалось скопировать»', async () => {
    const writeText = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const execCommand = vi.fn(() => false);
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      renderChatStrict({
        model: baseModel({ messages: [{ id: 's2', author: colleague, body: 'Не скопируется под StrictMode' }] }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Скопировать ответ' }));
      await waitFor(() =>
        expect(screen.getByTestId('chat-copy-status')).toHaveTextContent('Не удалось скопировать'),
      );
      expect(screen.getByRole('button', { name: 'Не удалось скопировать' })).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith('Не скопируется под StrictMode');
      expect(execCommand).toHaveBeenCalledWith('copy');
      await waitFor(
        () => expect(screen.getByRole('button', { name: 'Скопировать ответ' })).toBeInTheDocument(),
        { timeout: 4000 },
      );
      expect(screen.queryByTestId('chat-copy-status')).toBeNull();
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('StrictMode не ломает ленту: append при чтении истории не двигает scrollTop, prepend сохраняет якорь', async () => {
    const harness = installScrollHarness({ clientHeight: 300, rowHeight: 100 });
    try {
      const initial = [messageAt('sm1', 0, 400), messageAt('sm2', 1, 400), messageAt('sm3', 2, 400)];
      const { rerender } = renderChatStrict({ model: baseModel({ messages: initial }) });
      const body = screen.getByTestId('chat').querySelector('.apptrek-chat__body') as HTMLDivElement;

      // Читаем историю (далеко от нижнего края) — пришедшее снизу сообщение не сдвигает прокрутку.
      body.scrollTop = 200;
      fireEvent.scroll(body);
      await act(async () => {});
      const readingTop = body.scrollTop;
      rerender(
        <StrictMode>
          <I18nProvider>
            <ThemeProvider>
              <AppTrekChat testId="chat" model={baseModel({ messages: [...initial, messageAt('sm4', 3, 400)] })} />
            </ThemeProvider>
          </I18nProvider>
        </StrictMode>,
      );
      await act(async () => {});
      expect(body.scrollTop).toBe(readingTop);
      expect(document.querySelectorAll('.apptrek-chat__jump')).toHaveLength(1);

      // Подгрузка истории сверху: прежнее первое сообщение остаётся на месте экрана.
      const beforeAnchor = elementViewportTop(body, 'sm1');
      const beforeHeight = body.scrollHeight;
      const older = [messageAt('sm0', -1, 400)];
      rerender(
        <StrictMode>
          <I18nProvider>
            <ThemeProvider>
              <AppTrekChat
                testId="chat"
                model={baseModel({ messages: [...older, ...initial, messageAt('sm4', 3, 400)] })}
              />
            </ThemeProvider>
          </I18nProvider>
        </StrictMode>,
      );
      await act(async () => {});
      expect(elementViewportTop(body, 'sm1')).toBe(beforeAnchor);
      expect(body.scrollTop).toBe(readingTop + (body.scrollHeight - beforeHeight));
    } finally {
      harness.restore();
    }
  });

  /* ---------- Композер: UX-CHAT-02 этап A ---------- */

  it('composer: Enter с текстом отправляет один раз; Shift+Enter не отправляет и не меняет значение', async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    renderNode(<DraftHarness onSend={onSend} />);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    await user.type(input, '!');
    expect(input.value).toBe('Заметка!');
    // false = defaultPrevented: перенос строки не вставляется, черновик уходит в onSend.
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Заметка!');
    // Shift+Enter — перенос строки: preventDefault нет, отправки нет.
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('Заметка!');
  });

  it('composer: пустое и пробельное значение не отправляется, keydown предотвращён', () => {
    const onSend = vi.fn();
    const first = renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend, canSend: true },
      }),
    });
    const input = screen.getByTestId('chat-input');
    // false = defaultPrevented: Enter не отправляет и новую строку не вставляет.
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    first.unmount();

    const second = renderChat({
      model: baseModel({
        composer: { value: '   \n\t ', onChange: () => undefined, onSend, canSend: true },
      }),
    });
    const whitespaceInput = screen.getByTestId('chat-input');
    expect(fireEvent.keyDown(whitespaceInput, { key: 'Enter' })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    second.unmount();
  });

  it('composer: удержание Enter и IME-композиция не отправляют и не предотвращают default', () => {
    const onSend = vi.fn();
    renderChat({
      model: baseModel({
        composer: { value: 'Текст', onChange: () => undefined, onSend, canSend: true },
      }),
    });
    const input = screen.getByTestId('chat-input');
    // true = default не предотвращён: событие идёт обычным путём textarea.
    expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('composer: canSend=false — Enter не отправляет, но по-прежнему предотвращает default', () => {
    const onSend = vi.fn();
    renderChat({
      model: baseModel({
        composer: { value: 'Текст', onChange: () => undefined, onSend, canSend: false },
      }),
    });
    const input = screen.getByTestId('chat-input');
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('composer: на время pending поле disabled, после — фокус возвращается в поле', async () => {
    renderNode(<PendingHarness />);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toBeDisabled();
    // В браузере disabled-поле теряет фокус; jsdom фокус не снимает —
    // переводим фокус на соседнюю кнопку, как это сделал бы браузер.
    const resolve = screen.getByRole('button', { name: 'Завершить отправку' });
    act(() => resolve.focus());
    expect(document.activeElement).not.toBe(input);
    fireEvent.click(resolve);
    await waitFor(() => expect(input).not.toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it('composer: возврат фокуса работает и в StrictMode (mount→cleanup→mount эффектов)', async () => {
    renderNodeStrict(<PendingHarness />);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toBeDisabled();
    const resolve = screen.getByRole('button', { name: 'Завершить отправку' });
    act(() => resolve.focus());
    expect(document.activeElement).not.toBe(input);
    fireEvent.click(resolve);
    await waitFor(() => expect(input).not.toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it('composerHeightMetrics: пустое поле — ровно одна строка, без прокрутки', () => {
    // Реальные метрики поля: line-height 14×1.55 ≈ 21.7px, паддинги 4+4 → строка 30px.
    expect(composerHeightMetrics(0, 21.7, 4, 4)).toEqual({ height: 30, scrollable: false });
  });

  it('composerHeightMetrics: 8 строк — ровно максимум, 9+ — максимум и внутренняя прокрутка', () => {
    const lineHeight = 21.7;
    const paddings = 8;
    const max = composerHeightMetrics(lineHeight * 8 + paddings, lineHeight, 4, 4);
    expect(max.height).toBe(Math.ceil(lineHeight * 8 + paddings));
    // Лимит — ровно 8 строк: высота 9 строк уже не пропускается (против старого 200px).
    expect(max.height).not.toBe(Math.ceil(lineHeight * 9 + paddings));
    expect(max.scrollable).toBe(false);
    const over = composerHeightMetrics(lineHeight * 9 + paddings, lineHeight, 4, 4);
    expect(over.height).toBe(max.height);
    expect(over.scrollable).toBe(true);
  });

  it('composerHeightMetrics: компактные метрики считаются от переданных чисел, без хардкода', () => {
    expect(composerHeightMetrics(0, 18, 3, 3)).toEqual({ height: 24, scrollable: false });
    expect(composerHeightMetrics(26, 18, 3, 3)).toEqual({ height: 26, scrollable: false });
    expect(composerHeightMetrics(500, 18, 3, 3)).toEqual({ height: 150, scrollable: true });
  });

  it('composer: микрофон-заглушка disabled, с подписью, type=button и перед кнопкой отправки', () => {
    const onSend = vi.fn();
    renderChat({
      model: baseModel({
        composer: { value: 'Текст', onChange: () => undefined, onSend, canSend: true },
      }),
    });
    const mic = screen.getByTestId('chat-mic');
    const send = screen.getByTestId('chat-send');
    expect(mic).toBeDisabled();
    expect(mic).toHaveAttribute('type', 'button');
    expect(mic).toHaveAttribute('aria-label', 'Голосовой ввод — в разработке');
    expect(mic).toHaveAttribute('title', 'Голосовой ввод — в разработке');
    // mic идёт в дереве перед send (порядок: адресат → микрофон → отправка).
    expect(
      send.compareDocumentPosition(mic) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    // Неактивная заглушка не отправляет форму и не вызывает onSend.
    fireEvent.click(mic);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('composer: подпись микрофона локализуется (en)', () => {
    localStorage.setItem('apptrek.lang', 'en');
    renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true },
      }),
    });
    const mic = screen.getByTestId('chat-mic');
    expect(mic).toHaveAttribute('aria-label', 'Voice input — coming soon');
    expect(mic).toHaveAttribute('title', 'Voice input — coming soon');
  });

  it('composer: secondaryActions — подписи слева, клик не отправляет форму, Enter отправляет основное', () => {
    const onSend = vi.fn();
    const saveNote = vi.fn();
    const blocked = vi.fn();
    const first = renderChat({
      model: baseModel({
        composer: {
          value: 'Текст',
          onChange: () => undefined,
          onSend,
          canSend: true,
          sendLabel: 'Ответить',
          secondaryActions: [
            { id: 'note', label: 'Сохранить заметку', onClick: saveNote, title: 'Сохранить как заметку без ответа' },
            { id: 'locked', label: 'Недоступно', onClick: blocked, disabled: true },
            { id: 'busy', label: 'Отправляется', onClick: vi.fn(), pending: true },
          ],
        },
      }),
    });

    const note = screen.getByTestId('chat-secondary-note');
    expect(note).toHaveTextContent('Сохранить заметку');
    // type="button": клик по вторичному действию не отправляет форму.
    expect(note).toHaveAttribute('type', 'button');
    expect(note).toHaveAttribute('title', 'Сохранить как заметку без ответа');
    expect(note).not.toBeDisabled();

    expect(screen.getByTestId('chat-secondary-locked')).toBeDisabled();
    const busy = screen.getByTestId('chat-secondary-busy');
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');

    // Кнопки-подписи — слева в группе инструментов, до микрофона и отправки.
    const mic = screen.getByTestId('chat-mic');
    expect(note.closest('.apptrek-chat__composer-tools')).not.toBeNull();
    expect(mic.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    // Клик вызывает onClick действия и не вызывает onSend.
    fireEvent.click(note);
    expect(saveNote).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();

    // Enter по-прежнему отправляет основное действие.
    fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(saveNote).toHaveBeenCalledTimes(1);
    first.unmount();

    // pending композера блокирует и вторичные действия.
    renderChat({
      model: baseModel({
        composer: {
          value: 'Текст',
          onChange: () => undefined,
          onSend,
          canSend: true,
          pending: true,
          secondaryActions: [{ id: 'note', label: 'Сохранить заметку', onClick: saveNote }],
        },
      }),
    });
    fireEvent.click(screen.getByTestId('chat-secondary-note'));
    expect(saveNote).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('composer: chat.css не задаёт жёстких границ высоты поля, overflow по умолчанию скрыт', () => {
    const css = chatCssSource().replace(/\/\*[\s\S]*?\*\//g, '');
    const inputRule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((match) =>
        match[1].split(',').some((selector) => selector.trim() === '.apptrek-chat__input'),
      )
      .map((match) => match[2])
      .join('\n');
    expect(inputRule).not.toBe('');
    // min-height: 0 перебивает глобальное `textarea { min-height: 80px }` (styles/app.css):
    // иначе оно растягивает поле покоя; высоту задаёт JS (composerHeightMetrics).
    expect(inputRule).toMatch(/min-height\s*:\s*0\s*;/);
    // Пиксельных min-height/max-height нет (старые 24px/80px/200px) — высотой управляет JS.
    expect(inputRule).not.toMatch(/min-height\s*:\s*[\d.]+px/);
    expect(inputRule).not.toMatch(/max-height\s*:/);
    expect(inputRule).toMatch(/overflow-x\s*:\s*hidden/);
    expect(inputRule).toMatch(/overflow-y\s*:\s*hidden/);
    expect(inputRule).toMatch(/resize\s*:\s*none/);
  });

  /* ---------- Вложения: UX-CHAT-02 этап D ---------- */

  const draftOf = (overrides: Partial<ChatAttachmentDraft> = {}): ChatAttachmentDraft => ({
    id: 'd1',
    filename: 'brief.txt',
    mime: 'text/plain',
    sizeBytes: 12700,
    kind: 'text',
    status: 'ready',
    previewUrl: null,
    error: null,
    onRemove: vi.fn(),
    ...overrides,
  });

  it('attachments: «+» есть только при onFiles; клик открывает скрытый input, onFiles получает File', () => {
    const onFiles = vi.fn();
    const first = renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true },
      }),
    });
    expect(screen.queryByTestId('chat-attach')).toBeNull();
    expect(screen.queryByTestId('chat-file-input')).toBeNull();
    first.unmount();

    renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true, onFiles },
      }),
    });
    const input = screen.getByTestId('chat-file-input') as HTMLInputElement;
    expect(input).toHaveAttribute('multiple');
    expect(input).toHaveAttribute('accept', expect.stringContaining('image/png'));
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    const plus = screen.getByTestId('chat-attach');
    expect(plus).toHaveAttribute('aria-label', 'Прикрепить файлы');
    // Этап E2, п.6: подсказка у кнопки «+» с допустимыми типами и лимитами.
    expect(plus).toHaveAttribute('title', chatStrings('ru').attachHint);
    // «+» — первый элемент инструментов, левее выбора адресата.
    const tools = screen.getByTestId('chat-attach').closest('.apptrek-chat__composer-tools');
    expect(tools?.firstElementChild).toBe(plus);
    fireEvent.click(plus);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const png = new File(['png'], 'clip.png', { type: 'image/png' });
    const txt = new File(['txt'], 'note.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [png, txt] } });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles).toHaveBeenCalledWith([png, txt]);
    // Значение сброшено: повторный выбор того же файла снова вызывает onChange.
    expect(input.value).toBe('');
  });

  it('attachments: кнопка «+» disabled вместе с композером', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          disabled: true,
          onFiles: () => undefined,
        },
      }),
    });
    expect(screen.getByTestId('chat-attach')).toBeDisabled();
  });

  it('attachments: удаление чипа вызывает onRemove черновика', () => {
    const onRemove = vi.fn();
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [
            draftOf({ onRemove }),
            draftOf({ id: 'd2', filename: 'pic.png', mime: 'image/png', kind: 'image', previewUrl: '/portraits/p02.webp', onRemove: vi.fn() }),
          ],
        },
      }),
    });
    const row = screen.getByTestId('chat-attachments');
    expect(within(row).getAllByTestId('chat-attachment-remove')).toHaveLength(2);
    fireEvent.click(within(row).getAllByTestId('chat-attachment-remove')[0]);
    expect(onRemove).toHaveBeenCalledTimes(1);
    // Чип изображения рисует миниатюру 40×40 без alt-текста.
    const thumb = row.querySelector('.apptrek-chat-attach__thumb');
    expect(thumb).toHaveAttribute('src', '/portraits/p02.webp');
    expect(thumb).toHaveAttribute('alt', '');
  });

  it('attachments: состояния чипов — aria-busy у uploading, подпись «Загрузка…», у error текст ошибки и retry', () => {
    const retry = vi.fn();
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [
            draftOf({ status: 'uploading' }),
            draftOf({
              id: 'd2',
              filename: 'dump.exe',
              mime: 'application/octet-stream',
              status: 'error',
              error: 'Неподдерживаемый формат файла',
              retry,
            }),
          ],
        },
      }),
    });
    const row = screen.getByTestId('chat-attachments');
    const chips = row.querySelectorAll('.apptrek-chat-attach');
    expect(chips[0]).toHaveAttribute('aria-busy', 'true');
    expect(chips[0]).toHaveTextContent('Загрузка…');
    expect(chips[0].querySelector('.apptrek-chat-attach__spinner')).not.toBeNull();

    expect(chips[1]).not.toHaveAttribute('aria-busy');
    expect(chips[1]).toHaveTextContent('Неподдерживаемый формат файла');
    expect(chips[1].getAttribute('title')).toContain('Неподдерживаемый формат файла');
    fireEvent.click(within(row).getByTestId('chat-attachment-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('attachments: пустой текст и одно готовое вложение — Enter и submit отправляют', () => {
    const onSend = vi.fn();
    renderNode(
      <AttachmentHarness
        drafts={[draftOf()]}
        onSend={onSend}
      />,
    );
    const input = screen.getByTestId('chat-input');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('chat-send'));
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it('attachments: только uploading/error вложения и пустой текст — не отправляется', () => {
    const onSend = vi.fn();
    renderChat({
      model: baseModel({
        composer: {
          value: '   ',
          onChange: () => undefined,
          onSend,
          canSend: true,
          attachments: [
            draftOf({ status: 'uploading' }),
            draftOf({ id: 'd2', status: 'error', error: 'Не удалось загрузить файл' }),
          ],
        },
      }),
    });
    fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('chat-send'));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('attachments: drop — оверлей появляется на dragenter и исчезает на dragleave/drop, drop отдаёт файлы', () => {
    const onFiles = vi.fn();
    const { root } = renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true, onFiles },
      }),
    });
    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

    // Без файлов в переносе (обычный текст) — оверлея нет.
    fireEvent.dragEnter(root, { dataTransfer: { types: ['text/plain'] } });
    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } });
    expect(root).toHaveClass('apptrek-chat--dropping');
    expect(screen.getByTestId('chat-drop-overlay')).toHaveTextContent(
      'Отпустите файлы, чтобы прикрепить',
    );

    fireEvent.dragLeave(root);
    expect(root).not.toHaveClass('apptrek-chat--dropping');
    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } });
    const file = new File(['x'], 'dropped.txt', { type: 'text/plain' });
    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles).toHaveBeenCalledWith([file]);
    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    expect(root).not.toHaveClass('apptrek-chat--dropping');
  });

  it('attachments: drop без onFiles не перехватывается', () => {
    const { root } = renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true },
      }),
    });
    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.txt')] } });
    expect(root).not.toHaveClass('apptrek-chat--dropping');
  });

  it('attachments: paste изображения перехватывается, paste текста — нет', () => {
    const onFiles = vi.fn();
    renderChat({
      model: baseModel({
        composer: { value: '', onChange: () => undefined, onSend: vi.fn(), canSend: true, onFiles },
      }),
    });
    const input = screen.getByTestId('chat-input');
    const png = new File(['png'], 'clip.png', { type: 'image/png' });
    expect(fireEvent.paste(input, { clipboardData: { files: [png] } })).toBe(false);
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles).toHaveBeenCalledWith([png]);

    // Текст без файлов вставляется как раньше (default не предотвращён).
    expect(fireEvent.paste(input, { clipboardData: { files: [] } })).toBe(true);
    expect(onFiles).toHaveBeenCalledTimes(1);
  });

  it('attachments: лента — миниатюра и чип-ссылка на содержимое вложения', () => {    renderChat({
      model: baseModel({
        messages: [
          {
            id: 'att-msg',
            author: colleague,
            body: 'С вложениями',
            attachments: [
              {
                id: 'a-img',
                filename: 'shot.png',
                mime: 'image/png',
                kind: 'image',
                sizeBytes: 12345,
                url: '/api/v1/attachments/a-img/content',
              },
              {
                id: 'a-doc',
                filename: 'notes.csv',
                mime: 'text/csv',
                kind: 'text',
                sizeBytes: 12700,
                url: '/api/v1/attachments/a-doc/content',
              },
            ],
          },
        ],
      }),
    });
    const article = screen.getByTestId('chat-message-att-msg');
    const imageLink = article.querySelector('.apptrek-chat-attachlist__image');
    expect(imageLink).toHaveAttribute('href', '/api/v1/attachments/a-img/content');
    expect(imageLink).toHaveAttribute('target', '_blank');
    expect(imageLink).toHaveAttribute('rel', 'noreferrer');
    expect(imageLink).toHaveAttribute('aria-label', 'Открыть вложение');
    // Этап E2, п.6: у миниатюры изображения в ленте — подсказка об ограничении
    // видимости изображений моделью (вместо имени файла).
    expect(imageLink).toHaveAttribute('title', chatStrings('ru').imagesCurrentOnlyHint);
    const img = imageLink?.querySelector('img');
    expect(img).toHaveAttribute('src', '/api/v1/attachments/a-img/content');
    expect(img).toHaveAttribute('loading', 'lazy');

    const docLink = article.querySelector('.apptrek-chat-attachlist__file');
    expect(docLink).toHaveAttribute('href', '/api/v1/attachments/a-doc/content');
    expect(docLink).toHaveAttribute('download');
    expect(docLink).toHaveAttribute('aria-label', 'Скачать вложение');
    expect(docLink).toHaveTextContent('notes.csv');
    expect(docLink).toHaveTextContent('12,4 КБ');
  });

  it('attachments: без message.attachments блок вложений не рисуется', () => {
    renderChat({
      model: baseModel({ messages: [{ id: 'plain', author: colleague, body: 'Только текст' }] }),
    });
    expect(document.querySelector('.apptrek-chat-attachlist')).toBeNull();
  });

  it('formatBytes: байты, килобайты с запятой, мегабайты', () => {
    expect(formatBytes(0)).toBe('0 Б');
    expect(formatBytes(512)).toBe('512 Б');
    expect(formatBytes(1024)).toBe('1 КБ');
    expect(formatBytes(12700)).toBe('12,4 КБ');
    expect(formatBytes(1536)).toBe('1,5 КБ');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 МБ');
    expect(formatBytes(219136)).toBe('214 КБ');
  });

  /* ---------- Подсказки об ограничениях: UX-CHAT-02 этап E2, п.6 ---------- */

  it('hints: изображение в композере — imagesCurrentOnlyHint без longTextHint', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [
            draftOf({ id: 'img', filename: 'pic.png', mime: 'image/png', kind: 'image' }),
          ],
        },
      }),
    });
    const hints = screen.getByTestId('chat-attach-hints');
    expect(hints).toHaveTextContent(chatStrings('ru').imagesCurrentOnlyHint);
    expect(hints).not.toHaveTextContent(chatStrings('ru').longTextHint);
  });

  it('hints: готовый текст с textChars > 16000 — longTextHint', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [draftOf({ textChars: 20000 })],
        },
      }),
    });
    const hints = screen.getByTestId('chat-attach-hints');
    expect(hints).toHaveTextContent(chatStrings('ru').longTextHint);
    expect(hints).not.toHaveTextContent(chatStrings('ru').imagesCurrentOnlyHint);
  });

  it('hints: сумма textChars готовых текстов > 60000 — longTextHint даже при коротких файлах', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [
            draftOf({ id: 't1', textChars: 35000 }),
            draftOf({ id: 't2', textChars: 35000 }),
          ],
        },
      }),
    });
    expect(screen.getByTestId('chat-attach-hints')).toHaveTextContent(
      chatStrings('ru').longTextHint,
    );
  });

  it('hints: загружающийся текст с большим textChars подсказки не даёт (нужен ready)', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [draftOf({ status: 'uploading', textChars: null })],
        },
      }),
    });
    expect(screen.queryByTestId('chat-attach-hints')).toBeNull();
  });

  it('hints: без черновиков или без применимых условий элемента нет', () => {
    const first = renderChat({ model: baseModel() });
    expect(screen.queryByTestId('chat-attach-hints')).toBeNull();
    first.unmount();

    // Короткий готовый текст: подсказки не применимы.
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [draftOf({ textChars: 120 })],
        },
      }),
    });
    expect(screen.queryByTestId('chat-attach-hints')).toBeNull();
  });

  it('hints: применимы обе подсказки — показаны обе', () => {
    renderChat({
      model: baseModel({
        composer: {
          value: '',
          onChange: () => undefined,
          onSend: vi.fn(),
          canSend: true,
          attachments: [
            draftOf({ id: 'img', filename: 'pic.png', mime: 'image/png', kind: 'image' }),
            draftOf({ id: 'big', textChars: 20000 }),
          ],
        },
      }),
    });
    const hints = screen.getByTestId('chat-attach-hints');
    expect(hints).toHaveTextContent(chatStrings('ru').imagesCurrentOnlyHint);
    expect(hints).toHaveTextContent(chatStrings('ru').longTextHint);
    expect(within(hints).getAllByText(/.+/)).toHaveLength(2);
  });

  /* ---------- CR-03: пересчёт высоты при смене ширины ---------- */

  it('composer: ResizeObserver пересчитывает высоту при смене ширины и не зацикливается', () => {
    const callbacks: Array<ResizeObserverCallback> = [];
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    try {
      renderChat({
        model: baseModel({
          composer: {
            value: 'Длинный черновик сообщения',
            onChange: () => undefined,
            onSend: vi.fn(),
            canSend: true,
          },
        }),
      });
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
      // Раскладка в jsdom подменяется: метрики — inline-стили, geometry — свойства.
      input.style.lineHeight = '20px';
      input.style.paddingTop = '0px';
      input.style.paddingBottom = '0px';
      const setScrollHeight = (value: number) => {
        Object.defineProperty(input, 'scrollHeight', { configurable: true, value });
      };
      const setClientWidth = (value: number) => {
        Object.defineProperty(input, 'clientWidth', { configurable: true, value });
      };
      expect(callbacks).toHaveLength(1);
      const callback = callbacks[0];

      // Первое срабатывание после смены ширины: высота по текущему scrollHeight.
      setScrollHeight(40);
      setClientWidth(100);
      act(() => callback([], {} as ResizeObserver));
      expect(input.style.height).toBe('40px');
      expect(input.style.overflowY).toBe('hidden');

      // Ширина изменилась (окно/полноэкранный/панель) — высота пересчитана.
      setScrollHeight(100);
      setClientWidth(200);
      act(() => callback([], {} as ResizeObserver));
      expect(input.style.height).toBe('100px');

      // Повтор без смены ширины (сработал на собственную высоту поля) — пересчёта нет.
      setScrollHeight(200);
      act(() => callback([], {} as ResizeObserver));
      expect(input.style.height).toBe('100px');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
