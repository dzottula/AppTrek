import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError } from '../api/client';
import type { SecretaryChannel, SecretaryTurn } from '../api/types';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeProject,
  makeSecretaryChannel,
  makeSecretaryTurn,
  testParticipant,
} from '../test-utils';

function renderAt(path: string, client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

class TestStream extends EventTarget {
  static streams: TestStream[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor() {
    super();
    TestStream.streams.push(this);
  }

  secretaryUpdate(projectId: string) {
    this.dispatchEvent(new MessageEvent('secretary.channel_changed', {
      data: JSON.stringify({ id: 2, type: 'secretary.channel_changed', project_id: projectId }),
    }));
  }

  managementUpdate(projectId: string) {
    this.dispatchEvent(new MessageEvent('management.channel_changed', {
      data: JSON.stringify({ id: 3, type: 'management.channel_changed', project_id: projectId }),
    }));
  }
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  TestStream.streams = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const project = makeProject({ id: 'p1', name: 'Альфа' });

const ownerMessage = {
  id: 'sm1',
  discussion_id: 'sd1',
  number: 1,
  author_participant_id: testParticipant.id,
  author_name: 'Owner',
  body: 'Даша, какие решения приняты по задачам?',
  created_at: '2026-12-29T10:00:00Z',
  meta: null,
};

const dashaReply = {
  id: 'sm2',
  discussion_id: 'sd1',
  number: 2,
  author_participant_id: 'sec-part',
  author_name: 'Даша',
  body: 'Решение K-7 зафиксировано в библиотеке',
  created_at: '2026-12-29T10:01:00Z',
  meta: null,
};

function channel(overrides: Partial<SecretaryChannel> = {}): SecretaryChannel {
  return makeSecretaryChannel({ messages: [ownerMessage, dashaReply], ...overrides });
}

const queuedTurn: SecretaryTurn = {
  id: 'sturn1', target: 'secretary', generation: 'g1', status: 'queued',
  reason: null, can_resume: false, stop_requested: false, proposals_created: 0, usage: null,
};

/** Открывает вкладку «Даша» на знаниях проекта и возвращает userEvent-хелпер. */
async function openDasha(client: ReturnType<typeof makeApi>) {
  const user = userEvent.setup();
  renderAt('/projects/p1/knowledge', client);
  await user.click(await screen.findByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));
  return user;
}

describe('Канал Даши (KNOW-04 этап 3)', () => {
  it('загружает канал, показывает сообщения, участников и композер', async () => {
    const read = vi.fn().mockResolvedValue(channel());
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read,
        send: vi.fn().mockResolvedValue({ message: dashaReply, turns: [] }),
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    expect(within(chat).getByText('Даша, какие решения приняты по задачам?')).toBeInTheDocument();
    expect(within(chat).getByText('Решение K-7 зафиксировано в библиотеке')).toBeInTheDocument();
    const secretary = within(chat).getByTestId('chat-participant-secretary');
    expect(secretary).toHaveTextContent('Даша');
    expect(secretary).toHaveTextContent(ru['secretary.role.secretary']);
    expect(within(chat).getByLabelText(ru['secretary.message'])).toBeInTheDocument();
    expect(within(chat).getByRole('button', { name: ru['projectTab.team'] })).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith('p1');
  });

  it('отправляет сообщение с Idempotency-Key и client_message_id и очищает черновик при успехе', async () => {
    const read = vi.fn().mockResolvedValue(channel());
    const send = vi.fn().mockResolvedValue({ message: dashaReply, turns: [] });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: { key: () => 'key-1', read, send, stop: vi.fn() },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');

    await user.type(within(chat).getByLabelText(ru['secretary.message']), 'Изучи результаты задачи');
    await user.click(within(chat).getByTestId('chat-send'));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      'p1',
      { body: 'Изучи результаты задачи', client_message_id: expect.any(String) },
      expect.any(String),
    );
    const input = within(chat).getByLabelText(ru['secretary.message']) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('лиду композер недоступен: показано честное «только просмотр»', async () => {
    const send = vi.fn();
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({ owner: false, is_lead: true })),
        send,
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    expect(within(chat).queryByTestId('chat-input')).not.toBeInTheDocument();
    expect(within(chat).getByText(ru['secretary.ownerOnly'])).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('активный ход показывает активность, блокирует отправку и опрашивает канал до завершения', async () => {
    const read = vi.fn().mockResolvedValue(channel({ turns: [queuedTurn] }));
    const user = userEvent.setup();
    renderAt('/projects/p1/knowledge', makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read,
        send: vi.fn().mockResolvedValue({ message: dashaReply, turns: [] }),
        stop: vi.fn(),
      },
    }));
    await user.click(await screen.findByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    expect(read).toHaveBeenCalledTimes(1);

    expect(screen.getByText(ru['secretary.status.queued'])).toBeInTheDocument();
    expect(within(chat).getByTestId('chat-send')).toBeDisabled();

    // Опрос ~2 с идёт, пока ход queued/running…
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 4000,
      interval: 200,
    });

    // …и останавливается после завершения хода.
    read.mockResolvedValue(channel());
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(3), {
      timeout: 4000,
      interval: 200,
    });
    const after = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2400));
    expect(read.mock.calls.length).toBe(after);
  }, 15000);

  it('перечитывает канал по SSE secretary.channel_changed и игнорирует другие проекты', async () => {
    vi.stubGlobal('EventSource', TestStream);
    const read = vi.fn().mockResolvedValue(channel());
    const user = userEvent.setup();
    renderAt('/projects/p1/knowledge', makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: { key: () => 'key-1', read, send: vi.fn(), stop: vi.fn() },
    }));
    await user.click(await screen.findByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    expect(read).toHaveBeenCalledTimes(1);

    const stream = TestStream.streams[0];
    act(() => stream.managementUpdate('p1'));
    expect(read).toHaveBeenCalledTimes(1);
    act(() => stream.secretaryUpdate('p2'));
    expect(read).toHaveBeenCalledTimes(1);
    act(() => stream.secretaryUpdate('p1'));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it('пустой канал показывает честное пустое состояние без выдуманных сообщений', async () => {
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({ messages: [] })),
        send: vi.fn(),
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    expect(await within(chat).findByText(ru['secretary.empty'])).toBeInTheDocument();
    expect(within(chat).queryByTestId(/^chat-message-/)).not.toBeInTheDocument();
  });

  it('409 turn_in_progress при отправке: понятная ошибка, черновик сохранён, канал перечитан', async () => {
    const read = vi.fn().mockResolvedValue(channel());
    const send = vi.fn().mockRejectedValue(new ApiError(409, 'turn_in_progress', 'turn_in_progress'));
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: { key: () => 'key-1', read, send, stop: vi.fn() },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    expect(read).toHaveBeenCalledTimes(1);

    await user.type(within(chat).getByLabelText(ru['secretary.message']), 'Повтор вопроса');
    await user.click(within(chat).getByTestId('chat-send'));

    expect(await screen.findByRole('alert')).toHaveTextContent(ru['error.turn_in_progress']);
    expect((within(chat).getByLabelText(ru['secretary.message']) as HTMLTextAreaElement).value)
      .toBe('Повтор вопроса');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it('догружает предыдущие сообщения по before-курсору', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(channel({ before: 1 }))
      .mockResolvedValue(channel({ before: null }));
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: { key: () => 'key-1', read, send: vi.fn(), stop: vi.fn() },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    await user.click(within(chat).getByTestId('chat-older'));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p1', 1));
  });
});

describe('Остановка хода и итоги анализа (KNOW-04.2)', () => {
  it('активный ход running: кнопка «Остановить ход» вызывает stop с поколением хода', async () => {
    const read = vi.fn().mockResolvedValue(channel({
      turns: [makeSecretaryTurn({ status: 'running', generation: 'g9' })],
    }));
    const stop = vi.fn().mockResolvedValue(
      makeSecretaryTurn({ status: 'running', generation: 'g9', stop_requested: true }),
    );
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: { key: () => 'key-1', read, send: vi.fn(), stop },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');

    expect(within(chat).getByText(ru['secretary.status.running'])).toBeInTheDocument();
    await user.click(within(chat).getByRole('button', { name: ru['secretary.stop'] }));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(stop).toHaveBeenCalledWith('p1', 'sturn1', 'g9');
  });

  it('stop_requested: подпись «Останавливается…», кнопки Stop нет', async () => {
    const stop = vi.fn();
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({
          turns: [makeSecretaryTurn({ status: 'running', stop_requested: true })],
        })),
        send: vi.fn(),
        stop,
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    expect(await within(chat).findByText(ru['secretary.status.stopping'])).toBeInTheDocument();
    expect(within(chat).queryByRole('button', { name: ru['secretary.stop'] })).not.toBeInTheDocument();
    expect(stop).not.toHaveBeenCalled();
  });

  it('blocked turn_stopped: «Даша остановлена» с причиной; blocked max_steps: лимит шагов', async () => {
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({
          turns: [
            makeSecretaryTurn({ id: 'sturn9', status: 'blocked', reason: 'turn_stopped' }),
            makeSecretaryTurn({ id: 'sturn8', status: 'blocked', reason: 'max_steps' }),
          ],
        })),
        send: vi.fn(),
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    const stopped = within(chat).getByTestId('chat-activity-sturn9');
    expect(stopped).toHaveTextContent(ru['secretary.status.stopped']);
    expect(stopped).toHaveTextContent(ru['secretary.reason.turn_stopped']);
    const limited = within(chat).getByTestId('chat-activity-sturn8');
    expect(limited).toHaveTextContent(ru['secretary.status.blocked']);
    expect(limited).toHaveTextContent(ru['secretary.reason.max_steps']);
  });

  it('completed: «Анализ завершён», итог — прочерк или количество предложений', async () => {
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({
          turns: [
            makeSecretaryTurn({ id: 'sturn1', status: 'completed', proposals_created: 0 }),
            makeSecretaryTurn({ id: 'sturn2', status: 'completed', proposals_created: 2 }),
          ],
        })),
        send: vi.fn(),
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    const empty = within(chat).getByTestId('chat-activity-sturn1');
    expect(empty).toHaveTextContent(ru['secretary.status.analysisDone']);
    expect(empty).toHaveTextContent(ru['secretary.status.noChanges']);
    const created = within(chat).getByTestId('chat-activity-sturn2');
    expect(created).toHaveTextContent(ru['secretary.status.analysisDone']);
    expect(created)
      .toHaveTextContent(ru['secretary.status.proposalsCreated'].replace('{count}', '2'));
  });

  it('usage: в «Деталях» вызовы модели; пустые токены и стоимость — прочерки', async () => {
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      secretaryChat: {
        key: () => 'key-1',
        read: vi.fn().mockResolvedValue(channel({
          turns: [makeSecretaryTurn({
            status: 'completed',
            proposals_created: 1,
            usage: {
              calls: 2,
              status: 'ok',
              prompt_tokens: null,
              completion_tokens: null,
              cost_amount: null,
              currency: null,
              cost_unknown: false,
              latency_ms: null,
              error_code: null,
            },
          })],
        })),
        send: vi.fn(),
        stop: vi.fn(),
      },
    }));
    const chat = await screen.findByTestId('secretary-chat');
    await within(chat).findByText('Решение K-7 зафиксировано в библиотеке');
    const technical = within(chat).getByTestId('chat-technical');
    const calls = within(technical).getByText(ru['secretary.usageCalls']);
    expect(calls.nextElementSibling).toHaveTextContent('2');
    const tokens = within(technical).getByText(ru['mgchat.tokens']);
    expect(tokens.nextElementSibling).toHaveTextContent('— / —');
    const cost = within(technical).getByText(ru['mgchat.cost']);
    expect(cost.nextElementSibling).toHaveTextContent('—');
  });
});
