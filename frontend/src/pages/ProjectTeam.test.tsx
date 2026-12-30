import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../auth/AuthProvider';
import { ProjectMatrix, type MatrixCandidate } from '../components/ProjectMatrix';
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
import type { Colleague, FunctionName, Participant, ProjectMember } from '../api/types';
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
  colleague_id: null,
};

const aiCandidate: Participant = {
  id: '33333333-3333-3333-3333-333333333333',
  handle: 'alice',
  kind: 'ai',
  display_name: 'Alice',
  archived: false,
};

// Технический участник ИИ-коллеги: handle вида ai_*, имя — служебное.
function colleagueParticipant(
  id: string,
  colleagueId: string,
  handle: string,
): Participant {
  return {
    id,
    handle: `ai_${handle}`,
    kind: 'ai',
    display_name: `ИИ ${handle}`,
    archived: false,
    colleague_id: colleagueId,
  };
}

function projectMember(participantId: string, functions?: FunctionName[]): ProjectMember {
  return { ...memberMember, participant_id: participantId, functions };
}

function optionOf(select: HTMLSelectElement, value: string): HTMLOptionElement {
  const option = Array.from(select.options).find((entry) => entry.value === value);
  if (!option) {
    throw new Error(`option ${value} not found`);
  }
  return option;
}

function lastMatrixRow() {
  const matrix = screen.getByRole('table', { name: ru['staff.matrix'] });
  const rows = within(matrix).getAllByRole('row');
  return rows[rows.length - 1];
}

function lastColleagueSelect() {
  return within(lastMatrixRow()).getByRole('combobox', { name: /^Коллега —/ }) as HTMLSelectElement;
}

function lastRoleSelect() {
  return within(lastMatrixRow()).getByRole('combobox', { name: /^Роль \d+$/ });
}

function teamClient(overrides: Record<string, unknown> = {}) {
  const project = makeProject({ id: 'p1', name: 'Alpha', role: 'owner', management: {
    lead_id: null, advisor_id: null, lead_version: 0, advisor_version: 0,
    policy_version: 1, mode: 'a1', effective_autonomy: 'a1', can_configure: true, blockers: [],
  } });
  return makeApi({
    getProject: vi.fn().mockResolvedValue(project),
    saveProjectTeam: vi.fn().mockResolvedValue({ members: [ownerMember, memberMember] }),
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
    const external = colleagueParticipant('p-external', 'col-external', 'runner');
    renderAt('/projects/p1/team', teamClient({
      listParticipants: vi.fn().mockResolvedValue([testParticipant, humanPeer, aiCandidate, external]),
      listProjectMembers: vi.fn().mockResolvedValue([
        ownerMember, memberMember,
        { ...projectMember(aiCandidate.id), model: { name: 'vendor/model-v2', source: 'configured' } },
        { ...projectMember(external.id), model: { name: 'external/model', source: 'declared' } },
      ]),
    }));

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getByText('Owner')).toBeInTheDocument();
    expect(within(cards).getByText('Max')).toBeInTheDocument();
    expect(within(cards).queryByText(/model/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['pt.table'] }));
    const table = await screen.findByRole('table', { name: ru['pt.title'] });
    expect(within(table).getByRole('row', { name: /Max/ })).toHaveTextContent('—');
    expect(within(table).getByText(ru['pt.colRole'])).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: ru['pt.colModel'] })).toBeVisible();
    expect(within(table).getByRole('cell', { name: 'vendor/model-v2' })).toBeVisible();
    expect(within(table).getByRole('cell', { name: /external\/model · заявлена/ })).toBeVisible();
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

  it('falls back to short IDs when the participant list is denied and the project catalog fails', async () => {
    // T3: отказ глобального каталога участников И проектного каталога —
    // честная ошибка, подсказка и короткие ID вместо подмены пустым списком.
    renderAt(
      '/projects/p1/team',
      teamClient({
        listParticipants: vi
          .fn()
          .mockRejectedValue(new Error('denied')),
        listProjectColleagues: vi
          .fn()
          .mockRejectedValue(new Error('catalog denied')),
        listColleagues: vi.fn().mockRejectedValue(new Error('colleagues denied')),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getByText('11111111')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    expect(screen.getByText(ru['pt.participantsNote'])).toBeInTheDocument();
    // The kind filter stays hidden without participant data.
    expect(
      screen.queryByRole('tab', { name: ru['pt.filterAi'] }),
    ).not.toBeInTheDocument();
    // The failure is honest: error state with a retry, not «no participants».
    expect(screen.getByText('catalog denied')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['common.retry'] }),
    ).toBeInTheDocument();
  });

  it('shows an empty successful project catalog as an empty state, not an error', async () => {
    // T3: пустой успешный проектный каталог — отдельное состояние без
    // сообщения об ошибке.
    renderAt(
      '/projects/p1/team',
      teamClient({
        listParticipants: vi
          .fn()
          .mockRejectedValue(new Error('denied')),
        listProjectColleagues: vi.fn().mockResolvedValue([]),
        listColleagues: vi.fn().mockRejectedValue(new Error('colleagues denied')),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getByText('11111111')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    // The CATALOG error is not shown: the empty catalog is a success state.
    expect(screen.queryByText('catalog denied')).not.toBeInTheDocument();
    // The global colleagues list still failed honestly, next to the empty
    // form state.
    expect(screen.getByText('colleagues denied')).toBeInTheDocument();
    expect(screen.getByText(ru['staff.noCandidates'])).toBeInTheDocument();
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
            is_system_secretary: true,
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

describe('project team colleagues', () => {
  const alice: Colleague = makeColleague({
    id: 'col-alice',
    name: 'Alice',
    handle: 'alice',
    participant_id: 'p-alice',
    portrait_path: '/portraits/alice.webp',
  });
  const aliceParticipant = colleagueParticipant('p-alice', 'col-alice', 'alice');

  it('shows a colleague member by the colleague name, @handle and portrait', async () => {
    renderAt(
      '/projects/p1/team',
      teamClient({
        listProjectMembers: vi
          .fn()
          .mockResolvedValue([ownerMember, projectMember('p-alice')]),
        listParticipants: vi
          .fn()
          .mockResolvedValue([testParticipant, humanPeer, aliceParticipant]),
        listColleagues: vi.fn().mockResolvedValue([alice]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    const avatar = within(cards).getByRole('img', { name: 'Alice' });
    expect(avatar.querySelector('img')).toHaveAttribute(
      'src',
      '/portraits/alice.webp',
    );
    const card = avatar.closest('.project-card') as HTMLElement;
    expect(within(card).getByText('@alice')).toBeInTheDocument();
    // Технический handle и служебное имя участника не показываются.
    expect(within(cards).queryByText('@ai_alice')).not.toBeInTheDocument();
    expect(within(cards).queryByText('ИИ alice')).not.toBeInTheDocument();
    expect(within(card).getByTestId('member-kind')).toHaveTextContent(
      ru['pt.kindInternalColleague'],
    );
    expect(within(card).getByTestId('member-status')).toHaveTextContent(
      ru['colleagues.status.active'],
    );
  });

  it('distinguishes humans, internal and external colleagues and shows availability', async () => {
    const user = userEvent.setup();
    const goneHuman: Participant = { ...humanPeer, archived: true };
    const external: Colleague = makeColleague({
      id: 'col-eve',
      name: 'Eve',
      handle: 'eve',
      kind: 'external',
      status: 'disabled',
      participant_id: 'p-eve',
      external_model: 'gpt-5',
    });
    renderAt(
      '/projects/p1/team',
      teamClient({
        listProjectMembers: vi.fn().mockResolvedValue([
          ownerMember,
          { ...projectMember(humanPeer.id), archived: true },
          projectMember('p-alice'),
          projectMember('p-eve'),
        ]),
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          goneHuman,
          aliceParticipant,
          colleagueParticipant('p-eve', 'col-eve', 'eve'),
        ]),
        listColleagues: vi.fn().mockResolvedValue([alice, external]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    const kindAndStatus = (name: string) => {
      const card = within(cards).getByRole('img', { name }).closest('.project-card') as HTMLElement;
      return {
        kind: within(card).getByTestId('member-kind').textContent,
        status: within(card).getByTestId('member-status'),
      };
    };

    // Человек: активен или архивен.
    const owner = kindAndStatus('Owner');
    expect(owner.kind).toBe(ru['pt.kindHuman']);
    expect(owner.status).toHaveTextContent(ru['colleagues.status.active']);
    expect(within(cards).queryByRole('img', { name: 'Max' })).toBeNull();
    await userEvent.setup().click(screen.getByRole('checkbox', { name: ru['staff.showArchived'] }));
    const gone = kindAndStatus('Max');
    expect(gone.kind).toBe(ru['pt.kindHuman']);
    expect(gone.status).toHaveTextContent(ru['pt.statusArchivedHuman']);
    expect(gone.status).toHaveClass('chip-warn');

    // Внутренний коллега — активен; внешний — отключён (не архивный).
    const internal = kindAndStatus('Alice');
    expect(internal.kind).toBe(ru['pt.kindInternalColleague']);
    expect(internal.status).toHaveTextContent(ru['colleagues.status.active']);
    const externalCard = kindAndStatus('Eve');
    expect(externalCard.kind).toBe(ru['pt.kindExternalColleague']);
    expect(externalCard.status).toHaveTextContent(ru['colleagues.status.disabled']);
    expect(externalCard.status).toHaveClass('chip-warn');

    // В таблице те же тип и статус.
    await user.click(screen.getByRole('button', { name: ru['pt.table'] }));
    const table = await screen.findByRole('table', { name: ru['pt.title'] });
    expect(within(table).getAllByText(ru['colleagues.status.disabled']).length).toBeGreaterThan(0);
    expect(within(table).getAllByText(ru['pt.kindExternalColleague']).length).toBeGreaterThan(0);
  });

  it('labels a colleague candidate with name, @handle and kind, and adds them to the project', async () => {
    const user = userEvent.setup();
    const saveProjectTeam = vi.fn().mockResolvedValue({});
    renderAt(
      '/projects/p1/team',
      teamClient({
        saveProjectTeam,
        listParticipants: vi
          .fn()
          .mockResolvedValue([testParticipant, humanPeer, aliceParticipant]),
        listColleagues: vi.fn().mockResolvedValue([alice]),
      }),
    );

    await screen.findByTestId('team-cards');
    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    const select = lastColleagueSelect();
    const option = optionOf(select, 'p-alice');
    expect(option.textContent).toBe(
      `Alice (@alice) — ${ru['pt.kindInternalColleague']}`,
    );
    expect(option.disabled).toBe(false);

    await user.selectOptions(select, 'p-alice');

    expect(saveProjectTeam).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: ru['common.save'] }));
    expect(saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
      members: expect.objectContaining({ 'p-alice': { role: 'member', functions: [] } }),
    }));
  });

  it('disables inactive colleagues and omits archived candidates', async () => {
  const user = userEvent.setup();
    const external: Colleague = makeColleague({
      id: 'col-eve',
      name: 'Eve',
      handle: 'eve',
      kind: 'external',
      status: 'disabled',
      participant_id: 'p-eve',
    });
    const archived: Colleague = makeColleague({
      id: 'col-rob',
      name: 'Rob',
      handle: 'rob',
      status: 'archived',
      archived: true,
      participant_id: 'p-rob',
    });
    const leo: Participant = {
      id: '44444444-4444-4444-4444-444444444444',
      handle: 'leo',
      kind: 'human',
      display_name: 'Leo',
      archived: false,
      colleague_id: null,
    };
    renderAt(
      '/projects/p1/team',
      teamClient({
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          humanPeer,
          leo,
          colleagueParticipant('p-eve', 'col-eve', 'eve'),
          // Участник архивного коллеги формально не архивный.
          colleagueParticipant('p-rob', 'col-rob', 'rob'),
        ]),
        listColleagues: vi.fn().mockResolvedValue([external, archived]),
      }),
    );

    await screen.findByTestId('team-cards');
    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    const select = lastColleagueSelect();
    const disabled = optionOf(select, 'p-eve');
    expect(disabled.disabled).toBe(true);
    expect(disabled.textContent).toBe(
      `Eve (@eve) — ${ru['pt.kindExternalColleague']} · ${ru['colleagues.status.disabled']}`,
    );
    expect(Array.from(select.options).some(option => option.value === 'p-rob')).toBe(false);
    // Человек выбирается как раньше.
    const human = optionOf(select, leo.id);
    expect(human.disabled).toBe(false);
    expect(human.textContent).toBe('Leo (@leo)');
  });

  it('removing a colleague from the project does not disable or archive them', async () => {
    const user = userEvent.setup();
    const removeProjectMember = vi.fn().mockResolvedValue(undefined);
    const client = teamClient({
      removeProjectMember,
      listProjectMembers: vi
        .fn()
        .mockResolvedValue([ownerMember, projectMember('p-alice')]),
      listParticipants: vi
        .fn()
        .mockResolvedValue([testParticipant, humanPeer, aliceParticipant]),
      listColleagues: vi.fn().mockResolvedValue([alice]),
    });
    renderAt('/projects/p1/team', client);

    const cards = await screen.findByTestId('team-cards');
    const aliceCard = within(cards)
      .getByText('Alice')
      .closest('.project-card') as HTMLElement;
    await user.click(
      within(aliceCard).getByRole('button', { name: ru['team.remove'] }),
    );

    const dialog = await screen.findByRole('dialog', { name: ru['pt.removeTitle'] });
    // Подтверждение поясняет: глобально коллега не меняется.
    expect(dialog).toHaveTextContent(ru['pt.removeColleagueNote']);
    await user.click(
      within(dialog).getByRole('button', { name: ru['team.remove'] }),
    );

    await waitFor(() =>
      expect(removeProjectMember).toHaveBeenCalledWith('p1', 'p-alice'),
    );
    // Исключение — только существующий DELETE members: коллега остаётся активным.
    expect(client.archiveColleague).not.toHaveBeenCalled();
    expect(client.disableColleague).not.toHaveBeenCalled();
  });
});

describe('project team assignments', () => {
  it('does not offer a disabled colleague as a function holder or assignee', async () => {
    const user = userEvent.setup();
    const alice: Colleague = makeColleague({
      id: 'col-alice',
      name: 'Alice',
      handle: 'alice',
      participant_id: 'p-alice',
    });
    const rob: Colleague = makeColleague({
      id: 'col-rob',
      name: 'Rob',
      handle: 'rob',
      status: 'disabled',
      participant_id: 'p-rob',
    });
    renderAt(
      '/projects/p1/team',
      teamClient({
        getProject: vi.fn().mockResolvedValue(
          makeProject({
            id: 'p1',
            name: 'Alpha',
            role: 'owner',
            lead_id: testParticipant.id,
            lead_version: 1,
          }),
        ),
        listProjectMembers: vi.fn().mockResolvedValue([
          ownerMember,
          projectMember('p-alice', ['manager']),
          projectMember('p-rob', ['coder']),
        ]),
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          colleagueParticipant('p-alice', 'col-alice', 'alice'),
          colleagueParticipant('p-rob', 'col-rob', 'rob'),
        ]),
        listColleagues: vi.fn().mockResolvedValue([alice, rob]),
      }),
    );

    // Матрица состава: отключённый коллега виден с причиной, но не выбирается.
    const matrixSelect = (await screen.findByLabelText(
      /Коллега — Кодер/,
    )) as HTMLSelectElement;
    const robOption = optionOf(matrixSelect, 'p-rob');
    expect(robOption.disabled).toBe(true);
    expect(robOption.textContent).toBe('Rob');
    const aliceOption = optionOf(matrixSelect, 'p-alice');
    expect(aliceOption.disabled).toBe(false);
    expect(aliceOption.textContent).toBe('Alice');

    // Руководитель проекта: исполнителем — только активные участники.
    await user.click(screen.getByText('Управление задачами низкого риска'));
    await user.selectOptions(screen.getByLabelText('Действие'), 'start');
    const assignee = screen.getByLabelText('Исполнитель') as HTMLSelectElement;
    expect(Array.from(assignee.options).map((option) => option.value)).toEqual([
      '',
      'p-alice',
    ]);
  });

  it('starts with the two fixed roles and saves an optional technical advisor', async () => {
    const user = userEvent.setup();
    const client = teamClient({ listProjectMembers: vi.fn().mockResolvedValue([ownerMember]) });
    renderAt('/projects/p1/team', client);
    const matrix = await screen.findByRole('table', { name: ru['staff.matrix'] });
    expect(within(matrix).getAllByRole('row')).toHaveLength(3);
    expect(within(matrix).getByRole('row', { name: /Владелец/ })).toBeVisible();
    expect(within(matrix).getByLabelText(/Коллега — Менеджер проекта/)).toBeInTheDocument();
    expect(within(matrix).queryByLabelText(/Коллега — Технический советник/)).toBeNull();
    expect(screen.queryByText('Передать руководство')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    const role = lastRoleSelect();
    expect(within(role).queryByRole('option', { name: 'Менеджер задачи' })).toBeNull();
    await user.selectOptions(role, 'advisor');
    await user.selectOptions(within(matrix).getByLabelText(/Коллега — Технический советник/), humanPeer.id);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: ru['common.save'] }));
    expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
      advisor_id: humanPeer.id,
      members: expect.objectContaining({ [humanPeer.id]: { role: 'member', functions: [] } }),
    }));
  });

  it('confirms removal of an empty row without writing to the server', async () => {
    const user = userEvent.setup();
    const client = teamClient();
    renderAt('/projects/p1/team', client);
    const matrix = await screen.findByRole('table', { name: ru['staff.matrix'] });
    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    const remove = within(matrix).getByRole('button', { name: /Удалить строку/ });
    await user.click(remove);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: ru['common.cancel'] }));
    expect(remove).toBeVisible();

    await user.click(remove);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: ru['staff.removeRow'] }));
    expect(within(matrix).queryByRole('button', { name: /Удалить строку/ })).toBeNull();
    expect(screen.getByRole('button', { name: ru['common.save'] })).toBeDisabled();
    expect(client.saveProjectTeam).not.toHaveBeenCalled();
  });

  it('clears the optional advisor on save and retains the former advisor in the team', async () => {
    const user = userEvent.setup();
    const project = makeProject({ id: 'p1', role: 'owner', management: {
      lead_id: testParticipant.id, advisor_id: humanPeer.id, lead_version: 1, advisor_version: 2,
      policy_version: 1, mode: 'a1', effective_autonomy: 'a1', can_configure: true, blockers: [],
    } });
    const client = teamClient({ getProject: vi.fn().mockResolvedValue(project) });
    renderAt('/projects/p1/team', client);
    const matrix = await screen.findByRole('table', { name: ru['staff.matrix'] });
    const advisor = within(matrix).getByRole('row', { name: /Технический советник/ });
    await user.click(within(advisor).getByRole('button', { name: /Удалить строку/ }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: ru['staff.removeRow'] }));
    expect(client.saveProjectTeam).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: ru['common.save'] }));
    expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
      lead_id: testParticipant.id, advisor_id: null, advisor_version: 2,
      members: expect.objectContaining({ [humanPeer.id]: { role: 'member', functions: [] } }),
    }));
  });

});

describe('project team management', () => {
  it('adds an existing participant with a project role', async () => {
    const user = userEvent.setup();
    const saveProjectTeam = vi.fn().mockResolvedValue({});
    renderAt(
      '/projects/p1/team',
      teamClient({ saveProjectTeam }),
    );

    await screen.findByTestId('team-cards');
    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    expect(lastRoleSelect()).toBeEnabled();
    expect(lastColleagueSelect()).toBeEnabled();
    await user.selectOptions(
      within(lastMatrixRow()).getByRole('combobox', { name: /^Полномочия / }),
      'admin',
    );
    await user.selectOptions(lastColleagueSelect(), aiCandidate.id);
    await user.selectOptions(lastRoleSelect(), 'coder');

    expect(saveProjectTeam).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: ru['common.save'] }));
    expect(saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
      members: expect.objectContaining({ [aiCandidate.id]: { role: 'admin', functions: ['coder'] } }),
    }));
  });

  it('lets the owner replace the colleague in a new row and discard it before saving', async () => {
    const user = userEvent.setup();
    const client = teamClient();
    renderAt('/projects/p1/team', client);
    await user.click(await screen.findByRole('button', { name: ru['staff.insertRow'] }));
    await user.selectOptions(lastColleagueSelect(), aiCandidate.id);
    await user.selectOptions(lastRoleSelect(), 'coder');

    await user.selectOptions(lastColleagueSelect(), humanPeer.id);
    const replace = within(screen.getByRole('dialog', { name: ru['staff.replaceTitle'] }));
    await user.click(replace.getByRole('button', { name: ru['common.cancel'] }));
    expect(lastColleagueSelect()).toHaveValue(aiCandidate.id);
    await user.selectOptions(lastColleagueSelect(), humanPeer.id);
    await user.click(within(screen.getByRole('dialog', { name: ru['staff.replaceTitle'] }))
      .getByRole('button', { name: ru['staff.replaceConfirm'] }));
    expect(lastColleagueSelect()).toHaveValue(humanPeer.id);

    await user.click(within(lastMatrixRow()).getByRole('button', { name: /Удалить строку/ }));
    await user.click(within(screen.getByRole('dialog', { name: ru['staff.removeRowTitle'] }))
      .getByRole('button', { name: ru['staff.removeRow'] }));
    expect(screen.queryByLabelText(/Коллега — Кодер/)).toBeNull();
    expect(screen.getByRole('button', { name: ru['common.save'] })).toBeDisabled();
    expect(client.saveProjectTeam).not.toHaveBeenCalled();
    expect(client.removeProjectMember).not.toHaveBeenCalled();
  });

  it('discards a newly selected colleague from a row without an assigned role', async () => {
    const user = userEvent.setup();
    const client = teamClient();
    renderAt('/projects/p1/team', client);
    await user.click(await screen.findByRole('button', { name: ru['staff.insertRow'] }));
    await user.selectOptions(lastColleagueSelect(), aiCandidate.id);
    expect(screen.getByRole('button', { name: ru['common.save'] })).toBeEnabled();
    await user.click(within(lastMatrixRow()).getByRole('button', { name: /Удалить строку/ }));
    await user.click(within(screen.getByRole('dialog', { name: ru['staff.removeRowTitle'] }))
      .getByRole('button', { name: ru['staff.removeRow'] }));
    expect(screen.getByRole('button', { name: ru['common.save'] })).toBeDisabled();
    expect(client.saveProjectTeam).not.toHaveBeenCalled();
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
    await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
    await user.selectOptions(lastColleagueSelect(), '__invite__');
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
      screen.queryByRole('button', { name: ru['staff.insertRow'] }),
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
  const client = teamClient({
    listProjectMembers: vi.fn().mockResolvedValue([ownerMember, projectMember(humanPeer.id, ['manager'])]),
  });
  renderAt('/projects/p1/team', client);
  await user.click(await screen.findByRole('button', { name: ru['staff.insertRow'] }));
  await user.selectOptions(lastRoleSelect(), 'architect');
  await user.selectOptions(screen.getByLabelText(/Коллега — Архитектор/), humanPeer.id);
  await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
  await user.selectOptions(lastRoleSelect(), 'coder');
  await user.selectOptions(screen.getByLabelText(/Коллега — Кодер/), humanPeer.id);
  await user.click(screen.getByRole('button', { name: ru['common.save'] }));
  expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
    members: expect.objectContaining({ [humanPeer.id]: { role: 'member', functions: ['manager', 'architect', 'coder'] } }),
  }));
  expect(client.addProjectMember).not.toHaveBeenCalled();
});

it('блокирует выбор участника-коллеги при отказе загрузки коллег, не отправляет запрос и восстанавливается после повтора', async () => {
  const user = userEvent.setup();
  // T1: человек ещё не входит в проект — отдельная фикстура (humanPeer
  // уже участник и отфильтрован из кандидатов).
  const humanOutside: Participant = {
    id: '55555555-5555-5555-5555-555555555555',
    handle: 'nora',
    kind: 'human',
    display_name: 'Nora',
    archived: false,
    colleague_id: null,
  };
  const addProjectMember = vi.fn().mockResolvedValue(memberMember);
  const client = teamClient({
    addProjectMember,
    listParticipants: vi.fn().mockResolvedValue([
      testParticipant,
      humanOutside,
      colleagueParticipant('p-ai-unknown', 'col-ai-unknown', 'aiu'),
    ]),
    listColleagues: vi.fn().mockRejectedValue(new Error('boom')),
  });
  renderAt('/projects/p1/team', client);

  await screen.findByTestId('team-cards');
  await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
  // Форма остаётся доступной — ошибка показывается рядом с ней (Q1a).
  const select = lastColleagueSelect();
  const linked = optionOf(select, 'p-ai-unknown');
  // Связь по colleague_id не разрешима: вариант отключён с честной причиной.
  expect(linked.disabled).toBe(true);
  expect(linked.textContent).toContain(ru['pt.colleagueStatusUnknown']);
  // Явный человек (colleague_id === null) остаётся выбираемым.
  const human = optionOf(select, humanOutside.id);
  expect(human.disabled).toBe(false);
  expect(human.textContent).toBe('Nora (@nora)');
  // Честная ошибка рядом с формой, а не «участников нет».
  expect(screen.queryByText(ru['staff.noCandidates'])).not.toBeInTheDocument();
  expect(screen.getByText('boom')).toBeInTheDocument();

  // Недоступного кандидата выбрать нельзя, запрос на добавление не уходит.
  await user.selectOptions(select, 'p-ai-unknown');
  expect(select).toHaveValue('');
  expect(screen.getByRole('button', { name: ru['common.save'] })).toBeDisabled();
  expect(client.saveProjectTeam).not.toHaveBeenCalled();
  expect(addProjectMember).not.toHaveBeenCalled();

  vi.mocked(client.listColleagues).mockResolvedValue([
    makeColleague({
      id: 'col-ai-unknown',
      name: 'Alice Internal',
      handle: 'aiu',
      participant_id: 'p-ai-unknown',
      status: 'active',
    }),
  ]);
  await user.click(screen.getByRole('button', { name: ru['common.retry'] }));

  await waitFor(() => {
    expect(optionOf(select, 'p-ai-unknown').disabled).toBe(false);
  });
  // После восстановления человек по-прежнему доступен, ошибка исчезла.
  expect(optionOf(select, humanOutside.id).disabled).toBe(false);
  await waitFor(() => {
    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });
});

it('назначает нового менеджера и добавляет его одним запросом', async () => {
  const user = userEvent.setup();
  const client = teamClient();
  renderAt('/projects/p1/team', client);
  const selector = await screen.findByLabelText(/Коллега — Менеджер проекта/);
  await waitFor(() => expect(within(selector).getByText(/Alice/)).toBeInTheDocument());
  await user.selectOptions(selector, aiCandidate.id);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(client.saveProjectTeam).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: ru['common.save'] }));
  expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
    lead_id: aiCandidate.id,
    members: expect.objectContaining({ [aiCandidate.id]: { role: 'member', functions: [] } }),
  }));
  expect(client.addProjectMember).not.toHaveBeenCalled();
});

it('владелец проекта без прав администратора видит каталог коллег проекта', async () => {
  const user = userEvent.setup();
  const client = teamClient({
    listParticipants: vi.fn().mockRejectedValue(new Error('403')),
    listColleagues: vi.fn().mockRejectedValue(new Error('403')),
    listProjectColleagues: vi.fn().mockResolvedValue([
      makeColleague({ id: 'c1', name: 'Alice Internal', handle: 'alice', kind: 'internal', status: 'active', participant_id: 'pa1' }),
      makeColleague({ id: 'c2', name: 'Old Runner', handle: 'old-runner', kind: 'external', status: 'disabled', participant_id: 'pa2' }),
    ]),
  });
  renderAt('/projects/p1/team', client);
  await user.click(await screen.findByRole('button', { name: ru['staff.insertRow'] }));
  const select = lastColleagueSelect();
  await waitFor(() => expect(optionOf(select, 'pa1').disabled).toBe(false));
  expect(optionOf(select, 'pa1').textContent).toContain('Alice Internal');
  expect(optionOf(select, 'pa2').disabled).toBe(true);
});

it('ошибка проектного каталога сохраняется, даже если глобальные списки успешны', async () => {
  const user = userEvent.setup();
  const listProjectColleagues = vi
    .fn()
    .mockRejectedValue(new Error('catalog 500'));
  const client = teamClient({
    listParticipants: vi.fn().mockRejectedValue(new Error('403')),
    // Полный глобальный список коллег: участник pa1 резолвится после
    // восстановления каталога.
    listColleagues: vi.fn().mockResolvedValue([
      makeColleague({
        id: 'c1',
        name: 'Alice Internal',
        handle: 'alice',
        kind: 'internal',
        status: 'active',
        participant_id: 'pa1',
      }),
    ]),
    listProjectColleagues,
  });
  renderAt('/projects/p1/team', client);

  // Успешный глобальный список коллег не затирает ошибку проектного каталога.
  await screen.findByTestId('team-cards');
  await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
  expect(await screen.findByText('catalog 500')).toBeInTheDocument();
  expect(
    await screen.findByRole('button', { name: ru['common.retry'] }),
  ).toBeInTheDocument();

  // Повтор обращается к проектному каталогу текущего проекта ещё раз.
  vi.mocked(listProjectColleagues).mockResolvedValue([
    makeColleague({
      id: 'c1',
      name: 'Alice Internal',
      handle: 'alice',
      kind: 'internal',
      status: 'active',
      participant_id: 'pa1',
    }),
  ]);
  await user.click(screen.getByRole('button', { name: ru['common.retry'] }));
  const select = lastColleagueSelect();
  await waitFor(() => expect(optionOf(select, 'pa1').disabled).toBe(false));
  await waitFor(() => {
    expect(screen.queryByText('catalog 500')).not.toBeInTheDocument();
  });
  expect(listProjectColleagues).toHaveBeenCalledTimes(2);
});

it('неполный успешный ответ коллег блокирует связанного AI с неизвестным статусом', async () => {
  const addProjectMember = vi.fn().mockResolvedValue(memberMember);
  const user = userEvent.setup();
  const nora: Participant = {
    id: '55555555-5555-5555-5555-555555555555',
    handle: 'nora',
    kind: 'human',
    display_name: 'Nora',
    archived: false,
    colleague_id: null,
  };
  const client = teamClient({
    addProjectMember,
    // Участник 200 со связью colleague_id, а список коллег 200 без этой
    // карточки — связанный кандидат недоступен (Q1a, неполный HTTP 200).
    listParticipants: vi.fn().mockResolvedValue([
      testParticipant,
      nora,
      colleagueParticipant('p-ai-ghost', 'col-ai-ghost', 'ghost'),
    ]),
    listColleagues: vi.fn().mockResolvedValue([]),
  });
  renderAt('/projects/p1/team', client);

  await screen.findByTestId('team-cards');
  await user.click(screen.getByRole('button', { name: ru['staff.insertRow'] }));
  const select = lastColleagueSelect();
  const ghost = optionOf(select, 'p-ai-ghost');
  expect(ghost.disabled).toBe(true);
  expect(ghost.textContent).toContain(ru['pt.colleagueStatusUnknown']);
  const human = optionOf(select, nora.id);
  expect(human.disabled).toBe(false);

  await user.selectOptions(select, 'p-ai-ghost');
  expect(select).toHaveValue('');
  expect(screen.getByRole('button', { name: ru['common.save'] })).toBeDisabled();
  expect(client.saveProjectTeam).not.toHaveBeenCalled();
  expect(addProjectMember).not.toHaveBeenCalled();
});

it('подтверждает замену без потери других ролей и членства', async () => {
  const user = userEvent.setup();
  const client = teamClient();
  const project = makeProject({ id: 'p1', role: 'owner', management: {
    lead_id: humanPeer.id, advisor_id: null, lead_version: 2, advisor_version: 0,
    policy_version: 1, mode: 'a1', effective_autonomy: 'a1', can_configure: true, blockers: [],
  } });
  render(<I18nProvider><AuthProvider client={client}>
    <ProjectMatrix project={project} members={[ownerMember, projectMember(humanPeer.id, ['coder'])]}
      candidates={[{id: aiCandidate.id, label: 'Alice'}] satisfies MatrixCandidate[]}
      archived={new Set()} name={id => id} portrait={() => undefined} unavailable={() => null}
      editable refresh={vi.fn()} />
  </AuthProvider></I18nProvider>);
  const select = await screen.findByLabelText(/Коллега — Менеджер проекта/);
  await user.selectOptions(select, aiCandidate.id);
  await user.click(within(screen.getByRole('dialog')).getByRole('button', {name: ru['common.cancel']}));
  expect(select).toHaveValue(humanPeer.id);
  await user.selectOptions(select, aiCandidate.id);
  await user.click(within(screen.getByRole('dialog')).getByRole('button', {name: ru['staff.replaceConfirm']}));
  expect(select).toHaveValue(aiCandidate.id);
  await user.click(screen.getByRole('button', {name: ru['common.save']}));
  expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
    lead_id: aiCandidate.id, members: expect.objectContaining({
      [humanPeer.id]: {role: 'member', functions: ['coder']},
    }),
  }));
});


it.each([false, true])('warns about matching models without blocking the assignment (shared colleague: %s)', async (shared) => {
  const user = userEvent.setup();
  const model = { name: 'test/model', source: 'configured' };
  const project = makeProject({ id: 'p1', role: 'owner', management: {
    lead_id: humanPeer.id, advisor_id: null, lead_version: 2, advisor_version: 0,
    policy_version: 1, mode: 'a1', effective_autonomy: 'a1', can_configure: true, blockers: [],
  } });
  const client = teamClient({
    getProject: vi.fn().mockResolvedValue(project),
    listProjectMembers: vi.fn().mockResolvedValue([
      ownerMember, { ...memberMember, model }, { ...projectMember(aiCandidate.id), model },
    ]),
  });
  renderAt('/projects/p1/team', client);
  await user.click(await screen.findByRole('button', { name: ru['staff.insertRow'] }));
  await user.selectOptions(lastRoleSelect(), 'advisor');
  const advisor = shared ? humanPeer.id : aiCandidate.id;
  await user.selectOptions(lastColleagueSelect(), advisor);
  expect(screen.getByText(ru['staff.sameManagementModel'])).toBeVisible();
  await user.click(screen.getByRole('button', { name: ru['common.save'] }));
  expect(client.saveProjectTeam).toHaveBeenCalledWith('p1', expect.objectContaining({
    lead_id: humanPeer.id, advisor_id: advisor,
  }));
});
