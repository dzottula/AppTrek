import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeBudget,
  makeColleague,
  makeProject,
  makeProjectBudget,
  makeRun,
  makeTask,
  testMe,
  testParticipant,
} from '../test-utils';
import type { MeResponse } from '../api/types';

function adminSession(): MeResponse {
  return {
    ...testMe,
    memberships: [{ scope_kind: 'instance', scope_id: null, role: 'admin' }],
  };
}

function renderStats(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/statistics']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

const now = Date.now();
const iso = (daysAgo: number) => new Date(now - daysAgo * 24 * 3600 * 1000).toISOString();

/** Значение метрики по её подписи внутри блока сводки .metrics. */
function metricValue(label: string): string {
  const metrics = document.querySelector('.metrics');
  if (!metrics) {
    return '';
  }
  const block = Array.from(metrics.querySelectorAll('.ds-metric')).find(
    (el) => el.querySelector('.ds-metric-label')?.textContent === label,
  );
  return block?.querySelector('.ds-metric-value')?.textContent ?? '';
}

function statsClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    getMe: vi.fn().mockResolvedValue(adminSession()),
    listProjects: vi
      .fn()
      .mockResolvedValue([
        makeProject({ id: 'p1', name: 'Alpha' }),
        makeProject({ id: 'p2', slug: 'beta', name: 'Beta' }),
      ]),
    listTasks: vi.fn((projectId: string) =>
      Promise.resolve(
        projectId === 'p1'
          ? [
              makeTask({ id: 't1', state: 'in_progress', created_at: iso(2), done_at: null }),
              makeTask({ id: 't2', state: 'done', created_at: iso(3), done_at: iso(1) }),
              makeTask({ id: 't3', state: 'done', created_at: iso(40), done_at: iso(39) }),
            ]
          : [
              makeTask({
                id: 't4',
                project_id: 'p2',
                state: 'in_review',
                risk: 'high',
                created_at: iso(2),
                done_at: null,
              }),
            ],
      ),
    ),
    getProjectBudget: vi.fn((projectId: string) =>
      projectId === 'p1'
        ? Promise.resolve(makeProjectBudget())
        : Promise.reject(new Error('denied')),
    ),
    listColleagues: vi
      .fn()
      .mockResolvedValue([
        makeColleague({ id: 'col1' }),
        makeColleague({ id: 'col2', status: 'disabled' }),
      ]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    getInstallationBudget: vi.fn().mockResolvedValue(makeBudget()),
    listModelRuns: vi
      .fn()
      .mockResolvedValue({ runs: [makeRun()], total: 1, limit: 100, offset: 0 }),
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('global statistics', () => {
  it('aggregates real data over available projects with the period selector', async () => {
    const user = userEvent.setup();
    renderStats(statsClient());

    expect(
      await screen.findByRole('heading', { name: ru['gs.title'], level: 1 }),
    ).toBeInTheDocument();
    // Сводка по двум доступным проектам: 4 задачи; за 7 дней создано 3, завершена 1.
    await waitFor(() => expect(metricValue(ru['gs.metricTasks'])).toBe('4'));
    expect(metricValue(ru['gs.metricProjects'])).toBe('2');
    expect(metricValue(ru['gs.metricCreated'])).toBe('3');
    expect(metricValue(ru['gs.metricDone'])).toBe('1');
    // Частичных отказов нет — заметка неполноты не показывается.
    expect(screen.queryByText(ru['gs.partialNote'])).not.toBeInTheDocument();

    // Период «всё время»: создано 4, завершено 2.
    await user.selectOptions(screen.getByLabelText(ru['ps.period']), 'all');
    expect(metricValue(ru['gs.metricCreated'])).toBe('4');
    expect(metricValue(ru['gs.metricDone'])).toBe('2');
  });

  it('shows the projects table with budgets or an honest dash', async () => {
    const user = userEvent.setup();
    renderStats(statsClient());

    await screen.findByRole('heading', { name: ru['gs.title'], level: 1 });
    await user.click(
      await screen.findByRole('tab', { name: ru['gs.tabProjects'] }),
    );

    const table = screen.getByRole('table', { name: ru['gs.projectsTable'] });
    expect(table).toHaveTextContent('Alpha');
    expect(table).toHaveTextContent('Beta');
    // Бюджет Alpha известен; Beta недоступен — «—», не ноль.
    expect(table).toHaveTextContent('42.500000 USD');
    expect(table).toHaveTextContent('—');
  });

  it('keeps the colleagues tab honest: counts only, no rating', async () => {
    const user = userEvent.setup();
    renderStats(
      statsClient({
        listParticipants: vi.fn().mockRejectedValue(new Error('denied')),
      }),
    );

    await screen.findByRole('heading', { name: ru['gs.title'], level: 1 });
    await user.click(
      await screen.findByRole('tab', { name: ru['gs.tabColleagues'] }),
    );

    expect(screen.getByText(ru['ps.noRating'])).toBeInTheDocument();
    // Участники недоступны: «—» и честная пометка, не ноль.
    expect(screen.getByText(ru['gs.participantsDenied'])).toBeInTheDocument();
    const metrics = screen.getAllByText('—');
    expect(metrics.length).toBeGreaterThan(0);
    // Нет таблицы рейтинга и сортировок «лучший/хуже».
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows installation expenses to the admin and a hint to others', async () => {
    const user = userEvent.setup();
    renderStats(statsClient());

    await screen.findByRole('heading', { name: ru['gs.title'], level: 1 });
    await user.click(
      await screen.findByRole('tab', { name: ru['gs.tabExpenses'] }),
    );

    expect(screen.getByText(ru['gs.installationBudget'])).toBeInTheDocument();
    expect(screen.getByText(ru['gs.modelRuns'])).toBeInTheDocument();
    // Установочный бюджет: лимит и расход.
    expect(screen.getAllByText(/USD/).length).toBeGreaterThan(0);
    // Честная пометка о неизвестных расходах.
    expect(screen.getAllByText(ru['gs.unknownExpenses']).length).toBeGreaterThan(0);
  });

  it('hides installation-wide data from a non-admin with a hint', async () => {
    const user = userEvent.setup();
    renderStats(
      statsClient({ getMe: vi.fn().mockResolvedValue(testMe) }),
    );

    await screen.findByRole('heading', { name: ru['gs.title'], level: 1 });
    expect(screen.getByText(ru['gs.adminOnly'])).toBeInTheDocument();
    await user.click(
      await screen.findByRole('tab', { name: ru['gs.tabExpenses'] }),
    );
    expect(screen.queryByText(ru['gs.installationBudget'])).not.toBeInTheDocument();
    expect(screen.queryByText(ru['gs.modelRuns'])).not.toBeInTheDocument();
    // Проектные данные остаются доступными.
    expect(screen.getByRole('table', { name: ru['gs.projectsTable'] })).toBeInTheDocument();
  });

  it('marks the aggregate incomplete when a project fails to load', async () => {
    renderStats(
      statsClient({
        listTasks: vi.fn((projectId: string) =>
          projectId === 'p1'
            ? Promise.resolve([makeTask()])
            : Promise.reject(new Error('boom')),
        ),
      }),
    );

    await screen.findByRole('heading', { name: ru['gs.title'], level: 1 });
    expect(screen.getByText(ru['gs.partialNote'])).toBeInTheDocument();
  });
});
