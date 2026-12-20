import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject, makeTask, testParticipant } from '../test-utils';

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

function tabButton(labelStart: string): HTMLElement {
  const tab = screen
    .getAllByRole('tab')
    .find((node) => node.textContent?.startsWith(labelStart));
  if (!tab) {
    throw new Error(`tab "${labelStart}" not found`);
  }
  return tab;
}

async function workTable() {
  // jsdom does not apply the responsive CSS, so the table and the card list
  // are both present; queries are scoped to the table wrapper.
  const table = await screen.findByTestId('my-work-list');
  await within(table).findByRole('link', { name: '#1 Assigned active' });
  return table;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function clientWithTasks() {
  const p1 = makeProject({ id: 'p1', name: 'Alpha' });
  const p2 = makeProject({ id: 'p2', name: 'Beta' });
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([p1, p2]),
    listTasks: vi.fn().mockImplementation((projectId: string) => {
      if (projectId === 'p1') {
        return Promise.resolve([
          makeTask({
            id: 't1',
            number: 1,
            title: 'Assigned active',
            state: 'in_progress',
            risk: 'high',
            assignee_participant_id: testParticipant.id,
            updated_at: '2026-03-02T00:00:00+00:00',
          }),
          makeTask({
            id: 't2',
            number: 2,
            title: 'Review queue',
            state: 'in_review',
            updated_at: '2026-03-01T00:00:00+00:00',
          }),
          makeTask({
            id: 't3',
            number: 3,
            title: 'Finished',
            state: 'done',
            done_at: '2026-03-01T00:00:00+00:00',
          }),
        ]);
      }
      return Promise.resolve([
        makeTask({
          id: 't4',
          number: 4,
          title: 'Beta idea',
          state: 'idea',
          project_id: 'p2',
        }),
      ]);
    }),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
  });
}

describe('my work tabs and counters', () => {
  it('renders seven tabs with personal counts and honest dashes', async () => {
    renderAt('/my-work', clientWithTasks());

    await workTable();

    const expected: Array<[string, string]> = [
      // Личные дела: назначенные мне (t1) и созданные мной (t2, t4); чужих нет.
      [ru['myWork.tabAll'], '(3)'],
      [ru['myWork.tabMine'], '(1)'],
      [ru['myWork.tabApproval'], '(—)'],
      // Ревьюера по задаче серверный API не отдаёт: вкладка честно недоступна.
      [ru['myWork.tabReview'], '(—)'],
      [ru['myWork.tabQuestions'], '(—)'],
      [ru['myWork.tabWatched'], '(—)'],
      [ru['myWork.tabDone'], '(1)'],
    ];
    expected.forEach(([label, count]) => {
      expect(tabButton(label).textContent).toBe(`${label} ${count}`);
    });
  });

  it('shows an honest state on tabs without server API', async () => {
    const user = userEvent.setup();
    renderAt('/my-work', clientWithTasks());

    await workTable();

    await user.click(tabButton(ru['myWork.tabApproval']));
    expect(screen.getByText(ru['myWork.tabNotConnected'])).toBeInTheDocument();

    await user.click(tabButton(ru['myWork.tabReview']));
    expect(screen.getByText(ru['myWork.tabNotConnected'])).toBeInTheDocument();

    await user.click(tabButton(ru['myWork.tabQuestions']));
    expect(screen.getByText(ru['myWork.tabNotConnected'])).toBeInTheDocument();
    // No fabricated rows appear in the unconnected tabs.
    expect(screen.queryByText('Assigned active')).not.toBeInTheDocument();
    expect(screen.queryByText('Review queue')).not.toBeInTheDocument();
  });

  it('never shows other people’s tasks in the personal tabs', async () => {
    const user = userEvent.setup();
    const otherId = '22222222-2222-2222-2222-222222222222';
    const p1 = makeProject({ id: 'p1', name: 'Alpha' });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([p1]),
      listTasks: vi.fn().mockResolvedValue([
        makeTask({ id: 't1', title: 'Mine active', state: 'in_progress', assignee_participant_id: testParticipant.id }),
        makeTask({ id: 't2', title: 'Authored by me', state: 'planned', created_by: testParticipant.id }),
        makeTask({ id: 't3', title: 'Foreign assigned', state: 'in_progress', assignee_participant_id: otherId, created_by: otherId }),
        makeTask({ id: 't4', title: 'Foreign authored', state: 'planned', assignee_participant_id: otherId, created_by: otherId }),
        makeTask({ id: 't5', title: 'Foreign review', state: 'in_review', assignee_participant_id: otherId, created_by: otherId }),
      ]),
      listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    });
    renderAt('/my-work', client);

    const table = await screen.findByTestId('my-work-list');
    await within(table).findByRole('link', { name: /Mine active/ });

    const allTab = tabButton(ru['myWork.tabAll']);
    expect(allTab.textContent).toContain('(2)');
    // Чужие задачи не попадают в личные вкладки.
    expect(within(table).queryByRole('link', { name: /Foreign assigned/ })).not.toBeInTheDocument();
    expect(within(table).queryByRole('link', { name: /Foreign authored/ })).not.toBeInTheDocument();
    expect(within(table).queryByRole('link', { name: /Foreign review/ })).not.toBeInTheDocument();

    await user.click(tabButton(ru['myWork.tabMine']));
    const mineTable = await screen.findByTestId('my-work-list');
    expect(within(mineTable).getByRole('link', { name: /Mine active/ })).toBeInTheDocument();
    expect(within(mineTable).queryByRole('link', { name: /Authored by me/ })).not.toBeInTheDocument();
  });

  it('remembers the active tab in localStorage', async () => {
    const user = userEvent.setup();
    renderAt('/my-work', clientWithTasks());

    await workTable();
    await user.click(tabButton(ru['myWork.tabDone']));

    expect(localStorage.getItem('apptrek.myWorkTab')).toBe('done');
    const table = await screen.findByTestId('my-work-list');
    expect(
      await within(table).findByRole('link', { name: '#3 Finished' }),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole('link', { name: '#1 Assigned active' }),
    ).not.toBeInTheDocument();
  });
});

describe('my work filters and rows', () => {
  it('filters by project, risk and search query', async () => {
    const user = userEvent.setup();
    renderAt('/my-work', clientWithTasks());

    let table = await workTable();

    const projectSelect = screen.getByLabelText(ru['myWork.filterProject']);
    await user.selectOptions(projectSelect, 'p2');
    await waitFor(() =>
      expect(
        within(table).queryByRole('link', { name: '#1 Assigned active' }),
      ).not.toBeInTheDocument(),
    );
    expect(
      within(table).getByRole('link', { name: '#4 Beta idea' }),
    ).toBeInTheDocument();

    await user.selectOptions(projectSelect, '');
    table = await workTable();

    const riskSelect = screen.getByLabelText(ru['myWork.filterRisk']);
    await user.selectOptions(riskSelect, 'high');
    expect(
      within(table).getByRole('link', { name: '#1 Assigned active' }),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole('link', { name: '#4 Beta idea' }),
    ).not.toBeInTheDocument();

    await user.selectOptions(riskSelect, '');
    const search = screen.getByLabelText(ru['myWork.search']);
    await user.type(search, '#2');
    expect(
      within(table).getByRole('link', { name: '#2 Review queue' }),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole('link', { name: '#1 Assigned active' }),
    ).not.toBeInTheDocument();
  });

  it('renders the deadline column as «—» because the API has no due dates', async () => {
    renderAt('/my-work', clientWithTasks());
    const table = await screen.findByTestId('my-work-list');
    const header = within(table).getByText(ru['myWork.colDeadline']);
    expect(header).toBeInTheDocument();

    const firstRow = table.querySelector('tbody tr');
    expect(firstRow).not.toBeNull();
    const cells = Array.from(firstRow!.querySelectorAll('td'));
    const deadlineIndex = 6;
    expect(cells[deadlineIndex].textContent).toBe('—');
    // The author falls back to a readable participant name.
    expect(
      within(firstRow as HTMLElement).getAllByText('Owner').length,
    ).toBeGreaterThan(0);
  });
});
