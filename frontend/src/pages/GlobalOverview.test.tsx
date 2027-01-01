import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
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

function metricFor(label: string): HTMLElement {
  const metric = screen.getByText(label).closest('.ds-metric, .metric') as HTMLElement | null;
  if (!metric) {
    throw new Error(`metric "${label}" not found`);
  }
  return metric;
}

beforeEach(() => {
  localStorage.clear();
});

describe('global overview metrics', () => {
  it('counts real projects, tasks and shows «—» when colleagues are denied', async () => {
    const p1 = makeProject({ id: 'p1', name: 'Alpha' });
    const p2 = makeProject({ id: 'p2', name: 'Beta', archived: true });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([p1, p2]),
      listTasks: vi.fn().mockImplementation((projectId: string) =>
        projectId === 'p1'
          ? Promise.resolve([
              makeTask({
                id: 't1',
                state: 'in_progress',
                assignee_participant_id: testParticipant.id,
              }),
              makeTask({ id: 't2', state: 'in_review' }),
              makeTask({ id: 't3', state: 'done' }),
            ])
          : Promise.reject(new ApiError(403, 'not_a_member', 'denied')),
      ),
      listColleagues: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'denied')),
    });

    renderAt('/', client);

    await waitFor(() =>
      expect(within(metricFor(ru['go.metricActiveProjects'])).getByText('1')),
    );
    expect(
      within(metricFor(ru['go.metricActiveProjects'])).getByText('1'),
    ).toBeInTheDocument();

    await waitFor(() =>
      expect(
        within(metricFor(ru['go.metricTasksInProgress'])).getByText('1'),
      ).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(
        within(metricFor(ru['go.metricAwaiting'])).getByText('1'),
      ).toBeInTheDocument(),
    );

    const colleagues = metricFor(ru['go.metricColleagues']);
    expect(within(colleagues).getByText('—')).toBeInTheDocument();
    expect(within(colleagues).getByText(ru['go.colleaguesError'])).toBeInTheDocument();

    // Partial project failure is reported honestly, not as a zero.
    expect(await screen.findByText(ru['go.metricsPartial'])).toBeInTheDocument();
  });
});

describe('global overview attention and pulse', () => {
  it('lists only the user tasks and in-review tasks in the attention block', async () => {
    const p1 = makeProject({ id: 'p1', name: 'Alpha' });
    const mine = makeTask({
      id: 't1',
      number: 1,
      title: 'Mine task',
      state: 'planned',
      assignee_participant_id: testParticipant.id,
    });
    const others = makeTask({ id: 't2', number: 2, title: 'Other task', state: 'idea' });
    const review = makeTask({ id: 't3', number: 3, title: 'Review task', state: 'in_review' });
    const done = makeTask({
      id: 't4',
      number: 4,
      title: 'Done mine',
      state: 'done',
      assignee_participant_id: testParticipant.id,
    });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([p1]),
      listTasks: vi.fn().mockResolvedValue([mine, others, review, done]),
    });

    renderAt('/', client);

    const attention = await screen
      .findByText(ru['go.attentionTitle'])
      .then((node) => node.closest('.ds-card') as HTMLElement | null);
    expect(attention).not.toBeNull();

    await waitFor(() =>
      expect(
        within(attention!).getByRole('link', { name: '#1 Mine task' }),
      ).toBeInTheDocument(),
    );
    expect(
      within(attention!).getByRole('link', { name: '#3 Review task' }),
    ).toBeInTheDocument();
    expect(
      within(attention!).queryByRole('link', { name: '#2 Other task' }),
    ).not.toBeInTheDocument();
    expect(
      within(attention!).queryByRole('link', { name: '#4 Done mine' }),
    ).not.toBeInTheDocument();
    expect(within(attention!).getByText(ru['go.attentionNote'])).toBeInTheDocument();

    const link = within(attention!).getByRole('link', { name: '#1 Mine task' });
    expect(link.getAttribute('href')).toBe('/tasks/t1');
  });

  it('shows an honest pulse state and no fabricated events', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([]),
    });

    renderAt('/', client);

    expect(await screen.findByText(ru['go.pulseNotConnected'])).toBeInTheDocument();
    expect(screen.getByText(ru['go.recentNotConnected'])).toBeInTheDocument();
    // The Dasha block explains the missing summary API and offers the chat.
    expect(screen.getByText(ru['go.dashaSummary'])).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['go.openChat'] }),
    ).toBeInTheDocument();
  });
});
