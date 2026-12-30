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

  it('78. гасит собственную обводку поля чата, сохраняя акцентную рамку композера', () => {
    renderChat({
      model: baseModel({ composer: { value: '', onChange: vi.fn(), onSend: vi.fn(), canSend: false, pending: false, label: 'Сообщение' } }),
    });
    const input = screen.getByTestId('chat-input');
    expect(input).toHaveClass('apptrek-chat__input');
    expect(input.closest('.apptrek-chat__composer')).not.toBeNull();

    // В JSDOM стили из chat.css не применяются: читаем сами правила и сверяем,
    // что обводку поля гасит селектор специфичнее глобального :focus-visible
    // (класс + псевдокласс против `:focus-visible` и `.ds :focus-visible`).
    const css = chatCssSource().replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const outlineNone = rules.filter((match) => /outline\s*:\s*none/.test(match[2]));
    const fieldRule = outlineNone.filter((match) => match[1].includes('.apptrek-chat__input:focus-visible'));
    expect(fieldRule.length).toBeGreaterThan(0);
    // Гасится и :focus на всякий случай — оба селектора в одном правиле.
    expect(fieldRule.some((match) => match[1].includes('.apptrek-chat__input:focus,'))).toBe(true);

    // Акцентная рамка композера остаётся на :focus-within, обводка гасится
    // только у поля — не у кнопок (селектор без `button`/`:where`).
    expect(css).toMatch(/\.apptrek-chat__composer:focus-within\s*\{[^}]*border-color\s*:\s*var\(--accent\)/);
    const broad = outlineNone.filter((match) => !/\.apptrek-chat__input/.test(match[1]));
    expect(broad).toHaveLength(0);
  });
});
