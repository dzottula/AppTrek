import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError } from '../api/client';
import type { Attachment, ManagementProposal, StrategyChannel, StrategyTurn } from '../api/types';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { chatStrings } from '../shared/chat';
import { makeApi, makeColleague, makeProject, makeTask, testParticipant } from '../test-utils';
import { portraitForParticipant } from '../shared/ui/portraits';

const s = chatStrings('ru');

const uploadedAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  id: 'att-77',
  filename: 'brief.txt',
  mime: 'text/plain',
  kind: 'text',
  size_bytes: 11,
  sha256: 'a'.repeat(64),
  ...overrides,
});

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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const management = {
  lead_id: 'lead1', advisor_id: 'adv1', lead_version: 2, advisor_version: 1,
  policy_version: 1, mode: 'a2' as const, effective_autonomy: 'a2' as const,
  can_configure: true, blockers: [],
};
const project = makeProject({
  id: 'p1', name: 'Альфа', role: 'owner', management,
  lead_candidates: [
    { id: 'lead1', name: 'Виктор', kind: 'internal', handle: 'viktor', eligible: true },
    { id: 'adv1', name: 'Лев', kind: 'internal', handle: 'lev', eligible: true },
  ],
});

const queuedTurn: StrategyTurn = {
  id: 'run1', target: 'advisor', generation: 'g1', status: 'queued',
  reason: null, can_resume: false, usage: null,
};

function channel(overrides: Partial<StrategyChannel> = {}): StrategyChannel {
  return {
    id: 'd1', owner: true, active: true, lead_version: 2, advisor_version: 1,
    lead_id: 'lead1', advisor_id: 'adv1',
    participants: {
      lead: { target: 'lead', participant_id: 'lead1', name: 'Виктор', kind: 'internal', available: true, reason: null },
      advisor: { target: 'advisor', participant_id: 'adv1', name: 'Лев', kind: 'internal', available: true, reason: null },
    },
    messages: [
      { id: 'm1', author_participant_id: testParticipant.id, author_name: 'Owner', author_role: 'owner',
        body: 'Цель проекта — запустить MVP', created_at: '2026-12-29T10:00:00Z' },
      { id: 'm2', author_participant_id: 'lead1', author_name: 'Виктор', author_role: 'lead',
        body: 'Ответ менеджера по стратегии', created_at: '2026-12-29T10:01:00Z' },
    ],
    before: null, turns: [],
    ...overrides,
  };
}

function clientWith(strategy: Partial<Parameters<typeof makeApi>[0]> = {}) {
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([project]),
    getProject: vi.fn().mockResolvedValue(project),
    getStrategyChannel: vi.fn().mockResolvedValue(channel()),
    ...strategy,
  });
}

describe('Стратегическая сессия (PRJ-01.4)', () => {
  it('закрывает диалог принятого предложения при переходе в карточку задачи', async () => {
    const user = userEvent.setup();
    const title = 'Выгрузка категорий в CSV';
    const task = makeTask({ id: 't1', project_id: 'p1', title });
    const proposal: ManagementProposal = {
      id: 'proposal1', message_id: 'm2', source_message_id: 'm1', digest: 'digest', status: 'accepted',
      payload: { kind: 'create_tasks', directions: [], tasks: [{
        ref: 'csv', title, description: 'Выгрузить категории', goal: 'Сверка каталога',
        reason: 'Учёт категорий', risk: 'low', direction_ref: null, parent_ref: null, depends_on: [],
      }] },
      result: { task_ids: [task.id] },
    };
    renderAt('/projects/p1/strategy', clientWith({
      getTask: vi.fn().mockResolvedValue(task),
      getStrategyChannel: vi.fn().mockResolvedValue(channel({ proposals: [proposal] })),
    }));

    await user.click(await screen.findByRole('button', { name: ru['mgt02.viewProposal'] }));
    const dialog = screen.getByRole('dialog', { name: ru['mgt02.proposedTasks'] });
    await user.click(within(dialog).getByRole('link', { name: title }));

    expect(await screen.findByRole('heading', { name: title })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: ru['mgt02.proposedTasks'] })).not.toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: ru['task.tabManagement'] })).toBeEnabled();
  });

  it('показывает участников, историю с именами и ролями и поле сообщения', async () => {
    renderAt('/projects/p1/strategy', clientWith());
    expect(await screen.findByText('Ответ менеджера по стратегии')).toBeInTheDocument();
    const chat = screen.getByTestId('strategy-chat');
    expect(within(chat).getByText('Цель проекта — запустить MVP')).toBeInTheDocument();
    const lead = within(chat).getByTestId('chat-participant-lead');
    expect(lead).toHaveTextContent('Виктор');
    expect(lead).toHaveTextContent(ru['strategy.role.lead']);
    const advisor = within(chat).getByTestId('chat-participant-advisor');
    expect(advisor).toHaveTextContent('Лев');
    expect(advisor).toHaveTextContent(ru['strategy.role.advisor']);
    expect(within(chat).getByLabelText(ru['strategy.message'])).toBeInTheDocument();
    expect(within(chat).getByTestId('chat-fullscreen')).toBeInTheDocument();
    expect(within(chat).getByRole('button', { name: ru['projectTab.team'] })).toBeInTheDocument();
    expect(within(chat).queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
  });

  it('отправляет сообщение выбранному советнику и показывает ожидание ответа', async () => {
    const user = userEvent.setup();
    let sent = false;
    const sendStrategyMessage = vi.fn().mockImplementation(() => {
      sent = true;
      return Promise.resolve({ message: { id: 'm3' }, turns: [queuedTurn] });
    });
    const getStrategyChannel = vi.fn().mockImplementation(
      () => Promise.resolve(sent ? channel({ turns: [queuedTurn] }) : channel()),
    );
    renderAt('/projects/p1/strategy', clientWith({ sendStrategyMessage, getStrategyChannel }));
    await screen.findByText('Ответ менеджера по стратегии');

    const trigger = screen.getByRole('button', { name: `Кому: ${ru['strategy.toAll']}` });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: `${ru['strategy.role.advisor']} · Лев` }));
    await user.type(screen.getByLabelText(ru['strategy.message']), 'Оцени риски архитектуры');
    await user.click(screen.getByRole('button', { name: ru['strategy.send'] }));

    await waitFor(() => expect(sendStrategyMessage).toHaveBeenCalledWith(
      'p1',
      // UX-CHAT-02 (этап D): отправка всегда несёт attachment_ids (здесь пусто).
      { body: 'Оцени риски архитектуры', target: 'advisor', lead_version: 2, advisor_version: 1, attachment_ids: [] },
      expect.any(String),
    ));
    expect(await screen.findByText(new RegExp(ru['strategy.status.queued']))).toBeInTheDocument();
  });

  it('показывает понятное сообщение об отсутствии советника и не даёт его выбрать', async () => {
    const user = userEvent.setup();
    const sendStrategyMessage = vi.fn().mockResolvedValue({ message: {}, turns: [] });
    renderAt('/projects/p1/strategy', clientWith({
      sendStrategyMessage,
      getStrategyChannel: vi.fn().mockResolvedValue(channel({
        advisor_id: null,
        participants: {
          lead: channel().participants.lead,
          advisor: { target: 'advisor', participant_id: null, name: null, kind: null, available: false, reason: 'advisor_missing' },
        },
      })),
    }));
    const advisor = await screen.findByTestId('chat-participant-advisor');
    expect(advisor).toHaveTextContent(ru['strategy.notAssigned']);
    expect(within(advisor).getByRole('button', { name: 'Назначить' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: `Кому: ${ru['strategy.role.lead']} · Виктор` }));
    const menu = await screen.findByRole('group', { name: ru['strategy.addressee'] });
    const unavailable = within(menu).getAllByRole('button').filter((button) => (button as HTMLButtonElement).disabled);
    expect(unavailable).toHaveLength(2);
    expect(unavailable[0]).toHaveTextContent(ru['strategy.toAll']);
    expect(unavailable[1]).toHaveTextContent(ru['strategy.role.advisor']);
    expect(unavailable[1]).toHaveTextContent(ru['strategy.notAssigned']);
    await user.keyboard('{Escape}');

    await user.type(screen.getByLabelText(ru['strategy.message']), 'Вопрос менеджеру');
    await user.click(screen.getByRole('button', { name: ru['strategy.send'] }));
    await waitFor(() => expect(sendStrategyMessage).toHaveBeenCalledWith(
      'p1',
      // UX-CHAT-02 (этап D): отправка всегда несёт attachment_ids (здесь пусто).
      { body: 'Вопрос менеджеру', target: 'lead', lead_version: 2, advisor_version: 1, attachment_ids: [] },
      expect.any(String),
    ));
  });

  it('показывает ошибку сервера текстом причины', async () => {
    const user = userEvent.setup();
    const sendStrategyMessage = vi.fn().mockRejectedValue(new ApiError(409, 'turn_active', 'turn_active'));
    renderAt('/projects/p1/strategy', clientWith({ sendStrategyMessage }));
    await screen.findByText('Ответ менеджера по стратегии');
    await user.type(screen.getByLabelText(ru['strategy.message']), 'Ещё сообщение');
    await user.click(screen.getByRole('button', { name: ru['strategy.send'] }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ru['strategy.reason.turn_active']);
  });

  it('останавливает активный ход и возобновляет заблокированный', async () => {
    const user = userEvent.setup();
    const running: StrategyTurn = {
      id: 'run1', target: 'advisor', generation: 'g1', status: 'running',
      reason: null, can_resume: false, usage: null,
    };
    const blocked: StrategyTurn = {
      id: 'run2', target: 'lead', generation: 'g2', status: 'blocked',
      reason: null, can_resume: true, usage: null,
    };
    const controlStrategyTurn = vi.fn().mockResolvedValue({});
    const getStrategyChannel = vi.fn()
      .mockResolvedValueOnce(channel({ turns: [running] }))
      .mockResolvedValue(channel({ turns: [blocked] }));
    renderAt('/projects/p1/strategy', clientWith({ controlStrategyTurn, getStrategyChannel }));

    await user.click(await screen.findByRole('button', { name: ru['mgchat.stop'] }));
    await waitFor(() => expect(controlStrategyTurn).toHaveBeenCalledWith('p1', 'run1', 'stop', 'g1'));

    await user.click(await screen.findByRole('button', { name: ru['mgchat.resume'] }));
    await waitFor(() => expect(controlStrategyTurn).toHaveBeenCalledWith('p1', 'run2', 'resume', 'g2'));
  });

  it('догружает предыдущие сообщения истории', async () => {
    const user = userEvent.setup();
    const getStrategyChannel = vi.fn()
      .mockResolvedValue(channel({ before: 5 }));
    renderAt('/projects/p1/strategy', clientWith({ getStrategyChannel }));
    const chat = await screen.findByTestId('strategy-chat');
    await within(chat).findByText('Ответ менеджера по стратегии');

    await user.click(within(chat).getByTestId('chat-older'));
    await waitFor(() => expect(getStrategyChannel).toHaveBeenCalledWith('p1', 5));
  });

  it('не теряет выпавшие из свежей страницы сообщения после «Загрузить ещё»', async () => {
    const user = userEvent.setup();
    // Сервер нумерует сообщения подряд; id привязан к сообщению и не меняется.
    const message = (n: number) => ({
      id: `m${n}`,
      number: n,
      author_participant_id: testParticipant.id,
      author_name: 'Owner',
      author_role: 'owner' as const,
      body: `Сообщение ${n}`,
      created_at: '2026-12-29T10:00:00Z',
    });
    const pageOf = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
    const channelWith = (messages: ReturnType<typeof pageOf>, before: number | null) =>
      channel({ messages, before });
    const numbers = (nodes: HTMLElement[]) => nodes
      .map(node => Number((node.getAttribute('data-message-id') ?? '').replace(/^m/, '')));

    // Первый опрос — страница 101…150 (before 101). «Загрузить ещё» — 51…100.
    // После прихода двух ответов свежая страница сдвигается до 103…152:
    // 101 и 102 выпадают из неё и должны перейти в older.
    let shifted = false;
    const getStrategyChannel = vi.fn()
      .mockImplementation((_projectId: string, before?: number) => {
        if (before === 101) return Promise.resolve(channelWith(pageOf(51, 100), 51));
        if (before === 51) return Promise.resolve(channelWith(pageOf(1, 50), null));
        return Promise.resolve(channelWith(
          shifted ? pageOf(103, 152) : pageOf(101, 150),
          shifted ? 103 : 101,
        ));
      });
    renderAt('/projects/p1/strategy', clientWith({ getStrategyChannel }));
    const chat = await screen.findByTestId('strategy-chat');
    await within(chat).findByText('Сообщение 101');
    await within(chat).findByText('Сообщение 150');

    // «Загрузить ещё»: подгружается 51…100, в ленте 51…150.
    await user.click(within(chat).getByTestId('chat-older'));
    await waitFor(() => expect(getStrategyChannel).toHaveBeenCalledWith('p1', 101));
    await within(chat).findByText('Сообщение 51');
    expect(within(chat).getByTestId('chat-message-m150')).toBeInTheDocument();

    // Новые ответы сдвигают свежую страницу: 101 и 102 не должны пропасть.
    shifted = true;
    await waitFor(() => expect(within(chat).getByTestId('chat-message-m152')).toBeInTheDocument(), { timeout: 8000 });
    const ids = within(chat).getAllByTestId(/^chat-message-m/).map(node => node.getAttribute('data-message-id'));
    // Лента непрерывна: 51…152, по одному узлу на id (дедупликация).
    expect(ids).toHaveLength(102);
    expect(new Set(ids).size).toBe(102);
    expect(numbers(within(chat).getAllByTestId(/^chat-message-m/)))
      .toEqual(Array.from({ length: 102 }, (_, i) => 51 + i));

    // Повторный «Загрузить ещё» использует курсор 51 и отдаёт 1…50.
    await user.click(within(chat).getByTestId('chat-older'));
    await waitFor(() => expect(getStrategyChannel).toHaveBeenCalledWith('p1', 51));
    await within(chat).findByText('Сообщение 1');
    const full = within(chat).getAllByTestId(/^chat-message-m/).map(node => node.getAttribute('data-message-id'));
    expect(full).toHaveLength(152);
    expect(new Set(full).size).toBe(152);
    expect(numbers(within(chat).getAllByTestId(/^chat-message-m/)))
      .toEqual(Array.from({ length: 152 }, (_, i) => 1 + i));
  });

  it('показывает технические сведения последнего ответа', async () => {
    const used: StrategyTurn = {
      id: 'run3', target: 'lead', generation: 'g3', status: 'completed',
      reason: null, can_resume: false,
      usage: { prompt_tokens: 12, completion_tokens: 34, cost_amount: '0.010000', currency: 'USD', cost_unknown: false },
    };
    renderAt('/projects/p1/strategy', clientWith({
      getStrategyChannel: vi.fn().mockResolvedValue(channel({ turns: [used] })),
    }));
    const technical = await screen.findByTestId('chat-technical');
    expect(technical).toHaveTextContent(ru['mgchat.tokens']);
    expect(technical).toHaveTextContent('12 / 34');
  });

  it('предупреждает, что менеджер проекта — человек', async () => {
    renderAt('/projects/p1/strategy', clientWith({
      getStrategyChannel: vi.fn().mockResolvedValue(channel({
        participants: {
          lead: { ...channel().participants.lead, reason: 'human_participant' },
          advisor: channel().participants.advisor,
        },
      })),
    }));
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(ru['strategy.humanLead']);
  });

  it('берёт портрет участника в чате из portrait_path коллеги (UX-01.1)', async () => {
    const listColleagues = vi.fn().mockResolvedValue([
      makeColleague({
        id: 'col-lead', name: 'Елена Крылова', handle: 'elena',
        portrait_path: '/portraits/p11.webp', participant_id: 'lead1',
      }),
    ]);
    renderAt('/projects/p1/strategy', clientWith({ listColleagues }));
    const chat = await screen.findByTestId('strategy-chat');
    await within(chat).findByText('Ответ менеджера по стратегии');

    await waitFor(() => expect(listColleagues).toHaveBeenCalled());
    const lead = within(chat).getByTestId('chat-participant-lead');
    await waitFor(() => {
      expect(lead.querySelector('img')?.getAttribute('src')).toBe('/portraits/p11.webp');
    });
    // Портрет автора сообщения совпадает с портретом того же коллеги в панели.
    const author = within(chat).getByTestId('chat-message-m2');
    expect(author.querySelector('img')?.getAttribute('src')).toBe('/portraits/p11.webp');
  });

  it('работает с прежним портретом-хэшем, если каталог коллег не загрузился', async () => {
    const listColleagues = vi.fn().mockRejectedValue(new Error('colleagues denied'));
    renderAt('/projects/p1/strategy', clientWith({ listColleagues }));
    const chat = await screen.findByTestId('strategy-chat');
    await within(chat).findByText('Ответ менеджера по стратегии');

    expect(chat).toHaveTextContent('Цель проекта — запустить MVP');
    expect(within(chat).queryByRole('alert')).not.toBeInTheDocument();
    const lead = within(chat).getByTestId('chat-participant-lead');
    await waitFor(() => {
      expect(lead.querySelector('img')?.getAttribute('src'))
        .toBe(portraitForParticipant({ id: 'lead1', kind: 'internal' }));
    });
  });

  /* ---------- Вложения (UX-CHAT-02, этап D) ---------- */

  /** Кнопка «+» есть у владельца активного канала: приемник файлов подключён. */
  async function openStrategyChatWith(
    overrides: Parameters<typeof clientWith>[0] = {},
  ): Promise<HTMLElement> {
    renderAt('/projects/p1/strategy', clientWith(overrides));
    const chat = await screen.findByTestId('strategy-chat');
    await within(chat).findByText('Ответ менеджера по стратегии');
    expect(within(chat).getByTestId('chat-attach')).toBeInTheDocument();
    expect(within(chat).getByTestId('chat-file-input')).toBeInTheDocument();
    return chat;
  }

  function chooseFiles(chat: HTMLElement, files: File[]) {
    fireEvent.change(within(chat).getByTestId('chat-file-input'), { target: { files } });
  }

  it('вложения: неподходящий тип — черновик с ошибкой без сетевого запроса', async () => {
    const user = userEvent.setup();
    const uploadAttachment = vi.fn();
    const chat = await openStrategyChatWith({ uploadAttachment });
    await user.click(within(chat).getByTestId('chat-attach'));

    const bad = new File(['MZ'], 'virus.exe', { type: 'application/x-msdownload' });
    chooseFiles(chat, [bad]);

    const row = await within(chat).findByTestId('chat-attachments');
    expect(row).toHaveTextContent('virus.exe');
    expect(row).toHaveTextContent(s.unsupportedType);
    expect(row.querySelector('.apptrek-chat-attach--error')).not.toBeNull();
    expect(uploadAttachment).not.toHaveBeenCalled();

    // Ошибочный черновик блокирует отправку пустого сообщения.
    fireEvent.keyDown(within(chat).getByLabelText(ru['strategy.message']), { key: 'Enter' });
    expect(within(chat).getByTestId('chat-send')).toBeDisabled();
  });

  it('вложения: превышение лимита размера — ошибка без сети', async () => {
    const uploadAttachment = vi.fn();
    const chat = await openStrategyChatWith({ uploadAttachment });

    const big = new File([new Uint8Array(1024 * 1024 + 1)], 'big.txt', { type: 'text/plain' });
    chooseFiles(chat, [big]);

    const row = await within(chat).findByTestId('chat-attachments');
    expect(row).toHaveTextContent(s.fileTooLarge);
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it('вложения: успешная загрузка → ready, отправка без текста уходит с attachment_ids, черновики очищены', async () => {
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment());
    const sendStrategyMessage = vi.fn().mockResolvedValue({ message: { id: 'm3' }, turns: [] });
    const chat = await openStrategyChatWith({ uploadAttachment, sendStrategyMessage });

    chooseFiles(chat, [new File(['hello world'], 'brief.txt', { type: 'text/plain' })]);
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    expect(uploadAttachment).toHaveBeenCalledWith('p1', expect.any(File), expect.anything());

    // Загрузка завершилась: у чипа больше нет aria-busy, отправка доступна без текста.
    const row = within(chat).getByTestId('chat-attachments');
    await waitFor(() => expect(row.querySelector('.apptrek-chat-attach')).not.toHaveAttribute('aria-busy'));
    const send = within(chat).getByTestId('chat-send');
    expect(send).toBeEnabled();
    fireEvent.keyDown(within(chat).getByLabelText(ru['strategy.message']), { key: 'Enter' });

    await waitFor(() => expect(sendStrategyMessage).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ body: '', target: 'all', attachment_ids: ['att-77'] }),
      expect.any(String),
    ));
    // После успешной отправки черновики очищены.
    await waitFor(() =>
      expect(within(chat).queryByTestId('chat-attachments')).toBeNull(),
    );
  });

  it('вложения: vision_unsupported при отправке — черновики и текст сохраняются, отправка снова доступна', async () => {
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment());
    const sendStrategyMessage = vi.fn()
      .mockRejectedValue(new ApiError(422, 'vision_unsupported', 'vision unsupported'));
    const chat = await openStrategyChatWith({ uploadAttachment, sendStrategyMessage });

    chooseFiles(chat, [new File(['hello world'], 'brief.txt', { type: 'text/plain' })]);
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));

    const user = userEvent.setup();
    const textarea = within(chat).getByLabelText(ru['strategy.message']);
    await user.type(textarea, 'Смотрите вложение');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await within(chat).findByRole('alert')).toBeInTheDocument();
    // Черновик и текст не потеряны; после снятия pending отправка доступна.
    expect(within(chat).getByTestId('chat-attachments')).toHaveTextContent('brief.txt');
    expect(textarea).toHaveValue('Смотрите вложение');
    await waitFor(() => expect(within(chat).getByTestId('chat-send')).toBeEnabled());

    // Удаление черновика возвращает прежнее поведение: отправка по тексту.
    fireEvent.click(within(chat).getByTestId('chat-attachment-remove'));
    await waitFor(() =>
      expect(within(chat).queryByTestId('chat-attachments')).toBeNull(),
    );
    expect(within(chat).getByTestId('chat-send')).toBeEnabled();
  });

  it('вложения: vision_unsupported при отправке — понятный текст вместо сырого кода', async () => {
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment());
    const sendStrategyMessage = vi.fn()
      .mockRejectedValue(new ApiError(422, 'vision_unsupported', 'vision_unsupported'));
    const chat = await openStrategyChatWith({ uploadAttachment, sendStrategyMessage });

    chooseFiles(chat, [new File(['hello world'], 'brief.txt', { type: 'text/plain' })]);
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));

    const user = userEvent.setup();
    const textarea = within(chat).getByLabelText(ru['strategy.message']);
    await user.type(textarea, 'Смотрите вложение');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await within(chat).findByRole('alert')).toHaveTextContent(s.visionUnsupported);
    expect(within(chat).getByRole('alert')).not.toHaveTextContent('vision_unsupported');
    // Черновик и текст не потеряны; после снятия pending отправка доступна.
    expect(within(chat).getByTestId('chat-attachments')).toHaveTextContent('brief.txt');
    expect(textarea).toHaveValue('Смотрите вложение');
    await waitFor(() => expect(within(chat).getByTestId('chat-send')).toBeEnabled());

    // Удаление черновика возвращает прежнее поведение: отправка по тексту.
    fireEvent.click(within(chat).getByTestId('chat-attachment-remove'));
    await waitFor(() =>
      expect(within(chat).queryByTestId('chat-attachments')).toBeNull(),
    );
    expect(within(chat).getByTestId('chat-send')).toBeEnabled();
  });

  it('вложения: сообщения истории с attachments попадают в ленту со ссылками на содержимое', async () => {
    const messageWithFiles = {
      id: 'm3',
      author_participant_id: 'lead1',
      author_name: 'Виктор',
      author_role: 'lead' as const,
      body: 'Схема приложена',
      created_at: '2026-12-29T10:02:00Z',
      attachments: [
        uploadedAttachment({ id: 'att-9', filename: 'schema.png', mime: 'image/png', kind: 'image', size_bytes: 2048 }),
        uploadedAttachment({ id: 'att-10', filename: 'report.md', mime: 'text/markdown', kind: 'text', size_bytes: 4096 }),
      ],
    };
    renderAt('/projects/p1/strategy', clientWith({
      getStrategyChannel: vi.fn().mockResolvedValue(
        channel({ messages: [...channel().messages, messageWithFiles] }),
      ),
    }));
    const chat = await screen.findByTestId('strategy-chat');
    const message = await within(chat).findByTestId('chat-message-m3');

    const imageLink = message.querySelector('.apptrek-chat-attachlist__image');
    expect(imageLink).toHaveAttribute('href', '/api/v1/attachments/att-9/content');
    expect(imageLink).toHaveAttribute('target', '_blank');
    expect(message.querySelector('.apptrek-chat-attachlist__file')).toHaveAttribute(
      'href',
      '/api/v1/attachments/att-10/content',
    );
  });
});
