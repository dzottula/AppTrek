import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { managementChat } from '../api/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeProject,
  makeTask,
  testMe,
  testParticipant,
} from '../test-utils';
import type { PlanState } from '../api/types';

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

function overviewClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
) {
  const project = makeProject({ id: 'p1', name: 'Alpha', role: 'owner' });
  return makeApi({
    getProject: vi.fn().mockResolvedValue(project),
    listTasks: vi.fn().mockResolvedValue([
      makeTask({ id: 't1', number: 1, state: 'idea' }),
      makeTask({ id: 't2', number: 2, state: 'planned' }),
      makeTask({
        id: 't3',
        number: 3,
        state: 'planned',
        assignee_participant_id: null,
      }),
      makeTask({ id: 't4', number: 4, state: 'in_progress' }),
      makeTask({ id: 't5', number: 5, state: 'in_review' }),
      makeTask({ id: 't6', number: 6, state: 'done' }),
    ]),
    listProjects: vi.fn().mockResolvedValue([project]),
    ...overrides,
  });
}

const management = {
  lead_id: 'lead',
  lead_version: 1,
  advisor_id: 'expert',
  advisor_version: 1,
  policy_version: 2,
  mode: 'a2' as const,
  effective_autonomy: 'a2' as const,
  blockers: [],
  can_configure: false,
};

describe('project overview', () => {
  it('links stage counters to the board filtered by stage', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    const idea = await screen.findByRole('link', {
      name: new RegExp(ru['board.column.idea']),
    });
    expect(idea.getAttribute('href')).toBe('/projects/p1/board?stage=idea');

    const review = screen
      .getAllByRole('link', { name: new RegExp(ru['board.column.inReview']) })
      .find((link) => link.getAttribute('href') === '/projects/p1/board?stage=in_review');
    expect(review).toBeDefined();

    // The counter values are real: in_review has one task.
    expect(within(review!).getByText('1')).toBeInTheDocument();

    // Диаграмма распределения отражает все непустые статусы.
    await waitFor(() =>
      expect(
        screen.getByTestId('overview-task-bar').querySelectorAll('.task-bar-seg'),
      ).toHaveLength(5),
    );
  });

  it('shows progress of the approved plan from real data', async () => {
    const project = makeProject({
      id: 'p1',
      name: 'Alpha',
      role: 'owner',
      management,
    });
    const plan: PlanState = {
      active: {
        id: 'v1',
        number: 1,
        status: 'approved',
        digest: 'd',
        content: {
          strategy: 's',
          reason: 'r',
          stages: [
            { stage_id: 's1', order: 1, goal: 'Первый этап', outcomes: [], exit_criteria: [], detail: 'outline' },
            { stage_id: 's2', order: 2, goal: 'Второй этап', outcomes: [], exit_criteria: [], detail: 'outline' },
          ],
        },
        changes: { added: [], removed: [], changed: [] },
        decision: null,
      },
      history: [],
      before: null,
      progress_version: 1,
      current_stage_id: 's2',
      completed: { s1: { ok: 'done' } },
      window: {},
      stage_work: [
        { stage_id: 's1', task_id: 't1', title: 'One', number: 1, state: 'done', archived: false, blocked_by: [] },
        { stage_id: 's2', task_id: 't2', title: 'Two', number: 2, state: 'in_progress', archived: false, blocked_by: [] },
      ],
    };
    const spy = vi.spyOn(managementChat, 'plans').mockResolvedValue(plan);
    try {
      renderAt(
        '/projects/p1/overview',
        overviewClient({ getProject: vi.fn().mockResolvedValue(project) }),
      );

      const progress = await screen.findByTestId('overview-plan-progress');
      expect(progress).toHaveTextContent(`План v1`);
      expect(progress).toHaveTextContent('1 / 2');
      expect(screen.getByRole('link', { name: ru['po.planOpen'] })).toHaveAttribute(
        'href',
        '/projects/p1/plan',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('does not duplicate the team, management and documents blocks in the overview', async () => {
    const project = makeProject({ id: 'p1', name: 'Alpha', management });
    renderAt(
      '/projects/p1/overview',
      overviewClient({ getProject: vi.fn().mockResolvedValue(project) }),
    );

    await screen.findByTestId('overview-task-bar');
    expect(
      screen.queryByRole('region', { name: ru['management.title'] }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(ru['po.docsTitle'])).not.toBeInTheDocument();
    expect(screen.queryByText(ru['po.allTeam'])).not.toBeInTheDocument();
  });

  it('shows honest states for the plan and the pulse', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    expect(await screen.findByText(ru['po.planNotConnected'])).toBeInTheDocument();
    expect(await screen.findByText(ru['structure.activityEmpty'])).toBeInTheDocument();
    expect(screen.getByText(ru['po.attentionNote'])).toBeInTheDocument();
  });

  it('creates a task and opens the created task card', async () => {
    const user = userEvent.setup();
    const created = makeTask({ id: 't9', number: 9, title: 'Fresh task' });
    const client = overviewClient({
      createTask: vi.fn().mockResolvedValue(created),
    });

    renderAt('/projects/p1/overview', client);

    await user.click(
      await screen.findByRole('button', { name: ru['po.newTask'] }),
    );
    await user.type(
      screen.getByLabelText(ru['board.taskTitle']),
      'Fresh task',
    );
    const form = document.querySelector('form');
    expect(form).not.toBeNull();
    await user.click(
      within(form as HTMLElement).getByRole('button', {
        name: ru['board.create'],
      }),
    );

    await waitFor(() =>
      expect(client.createTask).toHaveBeenCalledWith('p1', {
        title: 'Fresh task',
        description: null,
        risk: 'low',
        autonomy: 'a1',
        formality: 'l1',
        spec_workflow: true,
      }),
    );
    // The app navigated to the task card route.
    await waitFor(() =>
      expect(client.getTask).toHaveBeenCalledWith('t9'),
    );
  });

  it('keeps risk and autonomy collapsed and formality inherited (CR-13)', async () => {
    const user = userEvent.setup();
    const client = overviewClient();

    renderAt('/projects/p1/overview', client);

    await user.click(
      await screen.findByRole('button', { name: ru['po.newTask'] }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: ru['board.newTask'],
    });
    // Риск и автономность раскрыты дополнительно, формальность наследуется:
    // жёсткого селектора процесса при создании нет.
    const advanced = dialog.querySelector('details.task-create-advanced');
    expect(advanced).not.toBeNull();
    expect((advanced as HTMLDetailsElement).open).toBe(false);
    expect(
      within(dialog).queryByLabelText(ru['board.formality']),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByText(ru['board.formalityInherited']),
    ).toBeInTheDocument();
  });

  it('shows an honest denial when the project is not accessible', async () => {
    const client = makeApi({
      getProject: vi
        .fn()
        .mockRejectedValue(new (await import('../api/client')).ApiError(403, 'http_403', 'no')),
    });

    renderAt('/projects/p1/overview', client);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.forbidden'],
    );
    // The session is a plain member; the honest state replaces the overview.
    expect(screen.queryByText(ru['po.planNotConnected'])).not.toBeInTheDocument();
    expect(testMe.participant.id).toBe(testParticipant.id);
  });
});

describe('project pulse page', () => {
  it('filters current activity by event type', async () => {
    const client = overviewClient();
    vi.mocked(client.getProjectActivity).mockResolvedValue({ events: [{
      id: 'one', kind: 'submitted', at: '2026-12-29T12:00:00Z', actor: 'Ревьювер', task_id: 't1',
    }] });
    renderAt('/projects/p1/pulse', client);

    expect(await screen.findByRole('link', { name: ru['structure.event.submitted'] })).toHaveAttribute('href', '/tasks/t1');
    expect(screen.getByText(ru['pp.subtitle'])).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: ru['po.pulseFilterAll'] })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: ru['po.pulseFilterProposals'] }));
    expect(await screen.findByText(ru['structure.activityEmpty'])).toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: ru['po.pulseFilterProposals'] }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: ru['po.pulseFilterResults'] }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: ru['po.pulseFilterImportant'] }),
    ).toBeInTheDocument();
  });
});
