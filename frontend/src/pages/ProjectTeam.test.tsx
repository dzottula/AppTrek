import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeColleague,
  makeProject,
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

const ownerMember = {
  participant_id: testParticipant.id,
  scope_kind: 'project',
  scope_id: 'p1',
  role: 'owner',
  archived: false,
  created_at: '2026-01-01T00:00:00+00:00',
};

const memberMember = {
  participant_id: '22222222-2222-2222-2222-222222222222',
  scope_kind: 'project',
  scope_id: 'p1',
  role: 'member',
  archived: false,
  created_at: '2026-01-01T00:00:00+00:00',
};

const humanPeer: Participant = {
  id: '22222222-2222-2222-2222-222222222222',
  handle: 'max',
  kind: 'human',
  display_name: 'Max',
  archived: false,
};

const aiCandidate: Participant = {
  id: '33333333-3333-3333-3333-333333333333',
  handle: 'alice',
  kind: 'ai',
  display_name: 'Alice',
  archived: false,
};

function teamClient(overrides: Record<string, unknown> = {}) {
  const project = makeProject({ id: 'p1', name: 'Alpha', role: 'owner' });
  return makeApi({
    getProject: vi.fn().mockResolvedValue(project),
    listProjectMembers: vi
      .fn()
      .mockResolvedValue([ownerMember, memberMember]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant, humanPeer, aiCandidate]),
    ...overrides,
  });
}

describe('project team view', () => {
  it('renders member cards and switches to the table view', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/team', teamClient());

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getByText('Owner')).toBeInTheDocument();
    expect(within(cards).getByText('Max')).toBeInTheDocument();
    // The model name is not shown on the card (TEAM-01).
    expect(within(cards).queryByText(/model/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['pt.table'] }));
    const table = await screen.findByRole('table', { name: ru['pt.title'] });
    expect(within(table).getAllByText('Max').length).toBeGreaterThan(0);
    expect(within(table).getByText(ru['pt.colRole'])).toBeInTheDocument();
  });

  it('filters by people and AI when participants are known', async () => {
    const user = userEvent.setup();
    const aiMember = {
      participant_id: aiCandidate.id,
      scope_kind: 'project',
      scope_id: 'p1',
      role: 'member',
      archived: false,
      created_at: '2026-01-01T00:00:00+00:00',
    };
    renderAt(
      '/projects/p1/team',
      teamClient({
        listProjectMembers: vi
          .fn()
          .mockResolvedValue([ownerMember, memberMember, aiMember]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    await waitFor(() => within(cards).getByText('Alice'));

    await user.click(screen.getByRole('tab', { name: ru['pt.filterAi'] }));
    expect(within(cards).getByText('Alice')).toBeInTheDocument();
    expect(within(cards).queryByText('Max')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['pt.filterHumans'] }));
    expect(within(cards).getByText('Max')).toBeInTheDocument();
    expect(within(cards).queryByText('Alice')).not.toBeInTheDocument();
  });

  it('falls back to short IDs when the participant list is denied', async () => {
    renderAt(
      '/projects/p1/team',
      teamClient({
        listParticipants: vi
          .fn()
          .mockRejectedValue(new Error('denied')),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getByText('11111111')).toBeInTheDocument();
    expect(screen.getByText(ru['pt.participantsNote'])).toBeInTheDocument();
    // The kind filter stays hidden without participant data.
    expect(
      screen.queryByRole('tab', { name: ru['pt.filterAi'] }),
    ).not.toBeInTheDocument();
  });
});

describe('project team portraits', () => {
  it('gives AI members their colleague portrait and keeps humans as monograms', async () => {
    const dashaMember = {
      participant_id: 'p-dasha',
      scope_kind: 'project',
      scope_id: 'p1',
      role: 'member',
      archived: false,
      created_at: '2026-01-01T00:00:00+00:00',
    };
    const dashaParticipant: Participant = {
      id: 'p-dasha',
      handle: 'dasha',
      kind: 'ai',
      display_name: 'Даша',
      archived: false,
    };
    renderAt(
      '/projects/p1/team',
      teamClient({
        listProjectMembers: vi
          .fn()
          .mockResolvedValue([ownerMember, memberMember, dashaMember]),
        listParticipants: vi
          .fn()
          .mockResolvedValue([testParticipant, humanPeer, dashaParticipant]),
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({
            id: 'col-dasha',
            name: 'Даша',
            handle: 'dasha',
            role: 'system_secretary',
            participant_id: 'p-dasha',
          }),
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');

    // Даша-участник получает постоянный портрет, а не библиотечный хэш.
    const dashaAvatar = within(cards).getByRole('img', { name: 'Даша' });
    expect(dashaAvatar.querySelector('img')).toHaveAttribute(
      'src',
      DASHA_PORTRAIT,
    );

    // Люди остаются монограммами.
    const maxAvatar = within(cards).getByRole('img', { name: 'Max' });
    expect(maxAvatar.querySelector('img')).toBeNull();
  });

  it('keeps the page working when the colleague list fails to load', async () => {
    const aiMember = {
      participant_id: aiCandidate.id,
      scope_kind: 'project',
      scope_id: 'p1',
      role: 'member',
      archived: false,
      created_at: '2026-01-01T00:00:00+00:00',
    };
    renderAt(
      '/projects/p1/team',
      teamClient({
        listProjectMembers: vi
          .fn()
          .mockResolvedValue([ownerMember, memberMember, aiMember]),
        listColleagues: vi.fn().mockRejectedValue(new Error('boom')),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    // Отказ коллег не ломает страницу: ИИ-участник получает резервный
    // детерминированный портрет, люди — монограммы.
    const aliceAvatar = within(cards).getByRole('img', { name: 'Alice' });
    expect(aliceAvatar.querySelector('img')).toHaveAttribute('src');
    const maxAvatar = within(cards).getByRole('img', { name: 'Max' });
    expect(maxAvatar.querySelector('img')).toBeNull();
  });
});

describe('project team management', () => {
  it('adds an existing participant with a project role', async () => {
    const user = userEvent.setup();
    const addProjectMember = vi.fn().mockResolvedValue(memberMember);
    renderAt(
      '/projects/p1/team',
      teamClient({ addProjectMember }),
    );

    await screen.findByTestId('team-cards');
    await user.type(screen.getByLabelText(ru['team.participant']), 'a');
    await user.selectOptions(
      screen.getByLabelText(ru['team.participant']),
      aiCandidate.id,
    );
    await user.selectOptions(
      screen.getByLabelText(ru['team.role']),
      'admin',
    );
    await user.click(screen.getByRole('button', { name: ru['team.add'] }));

    await waitFor(() =>
      expect(addProjectMember).toHaveBeenCalledWith('p1', aiCandidate.id, 'admin'),
    );
  });

  it('removes a member after confirmation and protects the owner', async () => {
    const user = userEvent.setup();
    const removeProjectMember = vi.fn().mockResolvedValue(undefined);
    renderAt(
      '/projects/p1/team',
      teamClient({ removeProjectMember }),
    );

    const cards = await screen.findByTestId('team-cards');
    const ownerCard = within(cards)
      .getByText('Owner')
      .closest('.project-card') as HTMLElement;
    // The owner has no remove button.
    expect(
      within(ownerCard).queryByRole('button', { name: ru['team.remove'] }),
    ).not.toBeInTheDocument();

    const maxCard = within(cards)
      .getByText('Max')
      .closest('.project-card') as HTMLElement;
    await user.click(
      within(maxCard).getByRole('button', { name: ru['team.remove'] }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: ru['pt.removeTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['team.remove'] }),
    );

    await waitFor(() =>
      expect(removeProjectMember).toHaveBeenCalledWith(
        'p1',
        memberMember.participant_id,
      ),
    );
  });

  it('invites a new person and shows the token once with copy actions', async () => {
    const user = userEvent.setup();
    const createInvitation = vi.fn().mockResolvedValue({
      id: 'inv1',
      token: 'invite-token-1',
      email: 'new@example.com',
      project_id: 'p1',
      role: 'member',
      expires_at: '2026-01-08T00:00:00+00:00',
    });
    renderAt('/projects/p1/team', teamClient({ createInvitation }));

    await screen.findByTestId('team-cards');
    await user.type(
      screen.getByLabelText(ru['team.inviteEmail']),
      'new@example.com',
    );
    // The owner role is not offered in the invite role select.
    const roleOptions = Array.from(
      (screen.getByLabelText(ru['team.inviteRole']) as HTMLSelectElement).options,
    ).map((option) => option.value);
    expect(roleOptions).toEqual(['admin', 'member', 'viewer']);

    await user.click(
      screen.getByRole('button', { name: ru['team.sendInvite'] }),
    );

    await waitFor(() =>
      expect(createInvitation).toHaveBeenCalledWith({
        email: 'new@example.com',
        project_id: 'p1',
        role: 'member',
      }),
    );
    expect(await screen.findByTestId('invite-token')).toHaveTextContent(
      'invite-token-1',
    );
    expect(
      screen.getByRole('button', { name: ru['team.copyToken'] }),
    ).toBeInTheDocument();
  });

  it('hides management forms from a plain member', async () => {
    const project = makeProject({ id: 'p1', name: 'Alpha', role: 'member' });
    renderAt(
      '/projects/p1/team',
      teamClient({
        getProject: vi.fn().mockResolvedValue(project),
      }),
    );

    await screen.findByTestId('team-cards');
    expect(
      screen.queryByRole('button', { name: ru['team.add'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['team.sendInvite'] }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(ru['team.adminOnly'])).toBeInTheDocument();
    expect(testMe.participant.id).toBe(testParticipant.id);
  });
});

it('сохраняет совмещение функций без повышения полномочий', async () => {
  const user = userEvent.setup();
  const client = teamClient();
  renderAt('/projects/p1/team',client);
  await user.selectOptions(await screen.findByLabelText('Коллега, строка 1'),humanPeer.id);
  await user.selectOptions(screen.getByLabelText('Коллега, строка 2'),humanPeer.id);
  await user.click(screen.getByRole('button',{name:'Сохранить состав'}));
  expect(client.setFunctions).toHaveBeenCalledWith('p1',[ownerMember,memberMember],[
    {...ownerMember, functions:[]}, {...memberMember, functions:['manager','architect']},
  ]);
  expect(client.addProjectMember).not.toHaveBeenCalled();
});

it('подтверждает проектный доступ отдельно от выбора менеджера из общей команды', async () => {
  const user = userEvent.setup();
  const client = teamClient();
  renderAt('/projects/p1/team',client);
  const selector = await screen.findByLabelText('Коллега, строка 1');
  await waitFor(() => expect(within(selector).getByText(/Alice/)).toBeInTheDocument());
  await user.selectOptions(selector, aiCandidate.id);
  expect(client.addProjectMember).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', {name:'Добавить в проект'}));
  expect(client.addProjectMember).toHaveBeenCalledWith('p1',aiCandidate.id,'member',
    {require_new:true, initial_function:'manager'});
});
