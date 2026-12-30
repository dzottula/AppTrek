import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { AppTrekChat, shouldSendOnKeyDown } from './AppTrekChat';
import type { AppTrekChatProps, ChatModel } from './types';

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
    const dayOne = new Date(2026, 11, 29, 12, 0).toISOString();
    const dayTwo = new Date(2026, 11, 30, 10, 0).toISOString();
    renderChat({
      model: baseModel({
        messages: [
          { id: 'a1', author: colleague, body: 'Первое', createdAt: dayOne },
          { id: 'a2', author: colleague, body: 'Второе', createdAt: new Date(2026, 11, 29, 12, 1).toISOString() },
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
});
