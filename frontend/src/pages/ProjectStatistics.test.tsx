import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeColleague,
  makeProject,
  makeProjectBudget,
  makeRun,
  makeTask,
  testParticipant,
} from '../test-utils';
import type { Participant } from '../api/types';
import { DASHA_PORTRAIT } from '../shared/ui/portraits';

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

function statsClient(overrides: Record<string, unknown> = {}) {
  const project = makeProject({ id: 'p1', name: 'Alpha', role: 'owner' });
  const iso = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return makeApi({
    getProject: vi.fn().mockResolvedValue(project),
    listTasks: vi.fn().mockResolvedValue([
      makeTask({ id: 't1', state: 'idea', created_at: iso(3) }),
      makeTask({ id: 't2', state: 'planned', created_at: iso(10) }),
      makeTask({
        id: 't3',
        state: 'done',
        created_at: iso(40),
        done_at: iso(2),
      }),
      makeTask({
        id: 't4',
        state: 'done',
        created_at: iso(40),
        done_at: iso(20),
        risk: 'high',
      }),
      makeTask({ id: 't5', state: 'in_review', created_at: iso(200) }),
      makeTask({ id: 't6', state: 'in_progress', created_at: iso(200), risk: 'critical' }),
    ]),
    getProjectBudget: vi.fn().mockResolvedValue(makeProjectBudget()),
    listModelRuns: vi.fn().mockResolvedValue({
      runs: [
        makeRun({ id: 'r1', project_id: 'p1', status: 'ok', cost_amount: '1.500000' }),
        makeRun({ id: 'r2', project_id: 'p1', status: 'error', cost_amount: '0.250000' }),
        makeRun({ id: 'r3', project_id: 'p1', status: 'blocked', cost_amount: null }),
        makeRun({ id: 'r4', project_id: 'p2', status: 'ok', cost_amount: '9.000000' }),
      ],
      total: 4,
      limit: 100,
      offset: 0,
    }),
    listProjectMembers: vi.fn().mockResolvedValue([
      {
        participant_id: testParticipant.id,
        scope_kind: 'project',
        scope_id: 'p1',
        role: 'owner',
        archived: false,
        created_at: iso(100),
      },
    ]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    ...overrides,
  });
}

describe('project statistics', () => {
  it('counts real tasks by stage, risk and period', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/statistics', statsClient());

    await screen.findByText(ru['ps.metricTotal']);
    await waitFor(() => {
      expect(
        screen.getByText(ru['ps.metricTotal']).closest('.ds-metric')!.textContent,
      ).toContain('6');
    });
    const createdMetric = screen
      .getByText(ru['ps.metricCreated'])
      .closest('.ds-metric')!;
    const doneMetric = screen
      .getByText(ru['ps.metricDone'])
      .closest('.ds-metric')!;

    // Default period is 30 days: created t1(3d)+t2(10d) = 2, done t3(2d)+t4(20d) = 2.
    expect(createdMetric.textContent).toContain('2');
    expect(doneMetric.textContent).toContain('2');
    expect(
      screen.getByText(ru['ps.metricTotal']).closest('.ds-metric')!.textContent,
    ).toContain('6');

    // Narrow the period to 7 days: created t1 = 1, done t3 = 1.
    await user.selectOptions(screen.getByLabelText(ru['ps.period']), '7');
    await waitFor(() => {
      expect(
        screen.getByText(ru['ps.metricCreated']).closest('.ds-metric')!.textContent,
      ).toContain('1');
    });
    expect(
      screen.getByText(ru['ps.metricDone']).closest('.ds-metric')!.textContent,
    ).toContain('1');

    // All time: done = 2.
    await user.selectOptions(screen.getByLabelText(ru['ps.period']), 'all');
    await waitFor(() => {
      expect(
        screen.getByText(ru['ps.metricDone']).closest('.ds-metric')!.textContent,
      ).toContain('2');
    });

    // Stage counts are real.
    expect(screen.getAllByText(ru['board.column.done']).length).toBeGreaterThan(0);
  });

  it('shows the project budget from the API', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/statistics', statsClient());

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabExpenses'] }));

    const panel = screen
      .getByText(ru['ps.budgetTitle'])
      .closest('.ds-card') as HTMLElement;
    expect(within(panel).getByText('100.000000 USD')).toBeInTheDocument();
    expect(within(panel).getByText('42.500000 USD')).toBeInTheDocument();
  });

  it('shows honest states for denied budget and runs', async () => {
    const user = userEvent.setup();
    renderAt(
      '/projects/p1/statistics',
      statsClient({
        getProjectBudget: vi
          .fn()
          .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
        listModelRuns: vi
          .fn()
          .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      }),
    );

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabExpenses'] }));

    expect(
      await screen.findByText(ru['ps.budgetDenied']),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['ps.runsDenied'])).toBeInTheDocument();
    // Unknown values are not shown as zeros.
    expect(
      within(screen.getByText(ru['ps.budgetTitle']).closest('.ds-card')!).queryByText(
        '0.000000 USD',
      ),
    ).not.toBeInTheDocument();
  });

  it('never rates colleagues', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/statistics', statsClient());

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabColleagues'] }));

    expect(screen.getByText(ru['ps.noRating'])).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: ru['ps.tabColleagues'] });
    expect(within(table).getByText('Owner')).toBeInTheDocument();
    // There is no accepted-count or success-rate column for people.
    expect(
      screen.queryByText(ru['ps.runsOk']),
    ).not.toBeInTheDocument();
  });

  it('shows the permanent Dasha portrait for the AI participant of the secretary', async () => {
    const user = userEvent.setup();
    const dashaParticipant: Participant = {
      id: 'p-dasha',
      handle: 'dasha',
      kind: 'ai',
      display_name: 'Даша',
      archived: false,
    };
    renderAt(
      '/projects/p1/statistics',
      statsClient({
        listProjectMembers: vi.fn().mockResolvedValue([
          {
            participant_id: testParticipant.id,
            scope_kind: 'project',
            scope_id: 'p1',
            role: 'owner',
            archived: false,
            created_at: '2026-01-01T00:00:00+00:00',
          },
          {
            participant_id: 'p-dasha',
            scope_kind: 'project',
            scope_id: 'p1',
            role: 'member',
            archived: false,
            created_at: '2026-01-01T00:00:00+00:00',
          },
        ]),
        listParticipants: vi
          .fn()
          .mockResolvedValue([testParticipant, dashaParticipant]),
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({
            id: 'col-dasha',
            name: 'Даша',
            handle: 'dasha',
            is_system_secretary: true,
            participant_id: 'p-dasha',
          }),
        ]),
      }),
    );

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabColleagues'] }));

    const table = await screen.findByRole('table', { name: ru['ps.tabColleagues'] });
    const dashaAvatar = within(table).getByRole('img', { name: 'Даша' });
    expect(dashaAvatar.querySelector('img')).toHaveAttribute('src', DASHA_PORTRAIT);
    // Человек — монограмма.
    const ownerAvatar = within(table).getByRole('img', { name: 'Owner' });
    expect(ownerAvatar.querySelector('img')).toBeNull();
  });

  it('sums only the known run costs of this project', async () => {
    const user = userEvent.setup();
    const iso = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    // Мок имитирует серверную фильтрацию project_id (CR-07): чужие прогоны
    // сервер не возвращает, а клиент обязан передавать фильтр.
    const listModelRuns = vi
      .fn()
      .mockImplementation((limit: number, offset: number, projectId?: string | null) => {
        const all = [
          makeRun({ id: 'r1', project_id: 'p1', status: 'ok', cost_amount: '1.500000', created_at: iso(1) }),
          makeRun({ id: 'r2', project_id: 'p1', status: 'error', cost_amount: '0.250000', created_at: iso(2) }),
          makeRun({ id: 'r3', project_id: 'p1', status: 'blocked', cost_amount: null, created_at: iso(3) }),
          makeRun({ id: 'r4', project_id: 'p2', status: 'ok', cost_amount: '9.000000', created_at: iso(1) }),
        ];
        const filtered = projectId
          ? all.filter((run) => run.project_id === projectId)
          : all;
        return Promise.resolve({
          runs: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset,
        });
      });
    renderAt('/projects/p1/statistics', statsClient({ listModelRuns }));

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabExpenses'] }));

    // Запрос прогонов несёт серверный фильтр проекта.
    await waitFor(() =>
      expect(listModelRuns).toHaveBeenCalledWith(200, 0, 'p1'),
    );

    // r1+r2 = 1.75 точно на строках; r3 без стоимости не считается нулём,
    // r4 другого проекта в выборку проекта не попадает.
    const block = await screen.findByTestId('known-expenses');
    expect(block).toHaveTextContent('1.750000');
    expect(block).toHaveTextContent('USD');
    // Прогон без стоимости показан как неизвестный расход, а не как ноль.
    expect(screen.getByText(`${ru['ps.unknownExpenses']} (1)`)).toBeInTheDocument();
  });

  it('marks a truncated run sample as incomplete', async () => {
    const user = userEvent.setup();
    const iso = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    const listModelRuns = vi.fn().mockImplementation((limit: number, offset: number) => {
      // Одна страница данных при серверном total = 3: выборка усекается лимитом.
      const all = [
        makeRun({ id: 'r1', project_id: 'p1', status: 'ok', cost_amount: '1.000000', created_at: iso(1) }),
      ];
      return Promise.resolve({
        runs: all.slice(offset, offset + limit),
        total: 3,
        limit,
        offset,
      });
    });
    renderAt('/projects/p1/statistics', statsClient({ listModelRuns }));

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabModels'] }));

    // Размер страницы не выдаётся за total: показан «1 / 3» и заметка о неполноте.
    expect(await screen.findByText('1 / 3')).toBeInTheDocument();
    expect(screen.getByText(/Показаны первые 1/)).toBeInTheDocument();
  });

  it('distinguishes «no known expenses» from zero', async () => {
    const user = userEvent.setup();
    const iso = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    renderAt(
      '/projects/p1/statistics',
      statsClient({
        listModelRuns: vi.fn().mockResolvedValue({
          runs: [
            makeRun({ id: 'r1', project_id: 'p1', status: 'ok', cost_amount: null, created_at: iso(1) }),
            makeRun({ id: 'r2', project_id: 'p1', status: 'ok', cost_amount: null, created_at: iso(2) }),
          ],
          total: 2,
          limit: 200,
          offset: 0,
        }),
      }),
    );

    await screen.findByText(ru['ps.metricTotal']);
    await user.click(screen.getByRole('tab', { name: ru['ps.tabExpenses'] }));

    expect(await screen.findByText(ru['ps.expensesNone'])).toBeInTheDocument();
    expect(screen.queryByTestId('known-expenses')).not.toBeInTheDocument();
  });
});
