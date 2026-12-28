import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { managementChat } from '../api/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeColleague,
  makeDocument,
  makeProject,
  makeTask,
  testMe,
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
    listProjectMembers: vi.fn().mockResolvedValue([
      {
        participant_id: testParticipant.id,
        scope_kind: 'project',
        scope_id: 'p1',
        role: 'owner',
        archived: false,
        created_at: '2026-01-01T00:00:00+00:00',
      },
    ]),
    listDocuments: vi.fn().mockResolvedValue([
      makeDocument({
        id: 'doc-passport',
        key: 'docs/passport.md',
        title: 'Паспорт проекта',
      }),
      makeDocument({
        id: 'doc-arch',
        key: 'docs/architecture.md',
        title: 'Архитектура',
      }),
      makeDocument({
        id: 'doc-decisions',
        key: 'docs/decisions.md',
        title: 'Решения',
      }),
      makeDocument({
        id: 'doc-other',
        key: 'docs/notes.md',
        title: 'Заметки',
      }),
    ]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    ...overrides,
  });
}

describe('project overview', () => {
  it('links stage counters to the board filtered by stage', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    await screen.findByText('Alpha');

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
  });

  it('shows the compact team in two columns and links to the full team', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    // The sidebar carries the same section name; pick the panel instance.
    await screen.findByText(ru['po.allTeam']);
    const teamPanels = screen
      .getAllByText(ru['nav.projectTeam'])
      .map((node) => node.closest('.panel'))
      .filter((node): node is HTMLElement => node !== null);
    const teamPanel = teamPanels[0];
    expect(teamPanel).toBeDefined();
    await waitFor(() =>
      expect(within(teamPanel!).getByText('Owner')).toBeInTheDocument(),
    );
    const compact = teamPanel!.querySelector('.compact-team');
    expect(compact).not.toBeNull();
    expect(
      screen.getByRole('link', { name: ru['po.allTeam'] }).getAttribute('href'),
    ).toBe('/projects/p1/team');
  });

  it('gives the AI participant in the compact team its colleague portrait', async () => {
    const dashaParticipant: Participant = {
      id: 'p-dasha',
      handle: 'dasha',
      kind: 'ai',
      display_name: 'Даша',
      archived: false,
    };
    renderAt(
      '/projects/p1/overview',
      overviewClient({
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

    await screen.findByText(ru['po.allTeam']);
    const teamPanels = screen
      .getAllByText(ru['nav.projectTeam'])
      .map((node) => node.closest('.panel'))
      .filter((node): node is HTMLElement => node !== null);
    const compact = teamPanels[0].querySelector('.compact-team') as HTMLElement;
    await waitFor(() =>
      expect(within(compact).getByText('Даша')).toBeInTheDocument(),
    );

    // ИИ-участник — постоянный портрет Даши, человек — монограмма.
    const dashaAvatar = within(compact).getByRole('img', { name: 'Даша' });
    expect(dashaAvatar.querySelector('img')).toHaveAttribute('src', DASHA_PORTRAIT);
    const ownerAvatar = within(compact).getByRole('img', { name: 'Owner' });
    expect(ownerAvatar.querySelector('img')).toBeNull();
  });

  it('lists at most the three standard documents', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    await screen.findByText(ru['po.docsTitle']);
    await waitFor(() =>
      expect(screen.getByText('Паспорт проекта')).toBeInTheDocument(),
    );
    expect(screen.getByText('Архитектура')).toBeInTheDocument();
    expect(screen.getByText('Решения')).toBeInTheDocument();
    // A non-standard document is not shown, and there is no fourth row.
    expect(screen.queryByText('Заметки')).not.toBeInTheDocument();
    // Каждая типовая ссылка ведёт на сам документ (CR-20), а не на список.
    const expected = [
      ['Паспорт проекта', '/documents/doc-passport'],
      ['Архитектура', '/documents/doc-arch'],
      ['Решения', '/documents/doc-decisions'],
    ];
    expected.forEach(([name, href]) => {
      expect(screen.getByRole('link', { name }).getAttribute('href')).toBe(
        href,
      );
    });
  });

  it('shows project management with no premature planning actions', async () => {
    const project = makeProject({ id: 'p1', management: {
      lead_id: 'lead', lead_version: 1, advisor_id: 'expert', advisor_version: 1,
      policy_version: 2, mode: 'a2', effective_autonomy: 'a2', blockers: [], can_configure: false,
    } });
    renderAt('/projects/p1/overview', overviewClient({ getProject: vi.fn().mockResolvedValue(project) }));
    const panel = await screen.findByRole('region', { name: ru['management.title'] });
    expect(within(panel).getByText('expert')).toBeVisible();
    expect(within(panel).getByText(/A2 ·/)).toBeVisible();
    expect(within(panel).getByRole('link')).toHaveAttribute('href', '/projects/p1/team');
    expect(within(panel).queryByRole('button')).toBeNull();
  });

  it('opens the project chat and sends an explicit reply request', async () => {
    const user = userEvent.setup();
    const project = makeProject({ id: 'p1', role: 'owner', management: {
      lead_id: 'lead', lead_version: 2, advisor_id: null, advisor_version: 0,
      policy_version: 1, mode: 'a1', effective_autonomy: 'a1',
      blockers: ['advisor_missing'], can_configure: true,
    } });
    const data = { id: 'chat', lead_version: 2, lead_id: 'lead', owner: true, is_lead: false,
      active: true, messages: [], before: null, turn: null };
    const read = vi.spyOn(managementChat, 'read').mockResolvedValue(data);
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    try {
      renderAt('/projects/p1/overview', overviewClient({ getProject: vi.fn().mockResolvedValue(project) }));
      await user.click(await screen.findByRole('button', { name: ru['mgchat.title'] }));
      await user.type(await screen.findByRole('textbox', { name: ru['mgchat.message'] }), 'What is next?');
      await user.click(screen.getByRole('button', { name: ru['mgchat.ask'] }));
      expect(read).toHaveBeenCalledWith('p1');
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith('p1', {
        body: 'What is next?', intent: 'request_reply', lead_version: 2, run_id: null,
      }, expect.any(String));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('shows honest states for the plan and the pulse', async () => {
    renderAt('/projects/p1/overview', overviewClient());

    expect(await screen.findByText(ru['po.planNotConnected'])).toBeInTheDocument();
    expect(screen.getByText(ru['po.pulseNotConnected'])).toBeInTheDocument();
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
  it('shows the honest not-connected state and type filters', async () => {
    renderAt('/projects/p1/pulse', overviewClient());

    await screen.findByText(ru['pp.notConnected']);
    expect(screen.getByText(ru['pp.subtitle'])).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: ru['po.pulseFilterAll'] })).toBeInTheDocument();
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
