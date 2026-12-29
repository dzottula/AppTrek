import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError } from '../api/client';
import type { StrategyChannel, StrategyTurn } from '../api/types';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject, testParticipant } from '../test-utils';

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
  it('показывает участников, историю с именами и ролями и поле сообщения', async () => {
    renderAt('/projects/p1/strategy', clientWith());
    expect(await screen.findByText('Ответ менеджера по стратегии')).toBeInTheDocument();
    const chat = screen.getByTestId('strategy-chat');
    expect(within(chat).getByText('Цель проекта — запустить MVP')).toBeInTheDocument();
    expect(within(chat).getByTestId('strategy-participant-lead')).toHaveTextContent('Виктор');
    expect(within(chat).getByTestId('strategy-participant-advisor')).toHaveTextContent('Лев');
    expect(within(chat).getAllByText(ru['strategy.role.lead']).length).toBeGreaterThan(0);
    expect(within(chat).getAllByText(ru['strategy.role.advisor']).length).toBeGreaterThan(0);
    expect(within(chat).getByLabelText(ru['strategy.message'])).toBeInTheDocument();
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

    await user.click(screen.getByRole('button', { name: `${ru['strategy.role.advisor']} · Лев` }));
    await user.type(screen.getByLabelText(ru['strategy.message']), 'Оцени риски архитектуры');
    await user.click(screen.getByRole('button', { name: ru['strategy.send'] }));

    await waitFor(() => expect(sendStrategyMessage).toHaveBeenCalledWith(
      'p1',
      { body: 'Оцени риски архитектуры', target: 'advisor', lead_version: 2, advisor_version: 1 },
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
    expect(await screen.findByTestId('strategy-advisor-missing')).toHaveTextContent(ru['strategy.advisorMissing']);
    expect(screen.getByRole('button', { name: ru['strategy.toAll'] })).toBeDisabled();
    expect(screen.getByRole('button', { name: `${ru['strategy.role.advisor']} · ${ru['strategy.notAssigned']}` })).toBeDisabled();

    await user.type(screen.getByLabelText(ru['strategy.message']), 'Вопрос менеджеру');
    await user.click(screen.getByRole('button', { name: ru['strategy.send'] }));
    await waitFor(() => expect(sendStrategyMessage).toHaveBeenCalledWith(
      'p1',
      { body: 'Вопрос менеджеру', target: 'lead', lead_version: 2, advisor_version: 1 },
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
});
