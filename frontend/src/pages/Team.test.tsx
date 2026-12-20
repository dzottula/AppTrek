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
  makeConfig,
  makeProject,
  testMe,
  testParticipant,
} from '../test-utils';
import type { MeResponse, ProjectMember } from '../api/types';

function adminSession(): MeResponse {
  return {
    ...testMe,
    memberships: [{ scope_kind: 'instance', scope_id: null, role: 'admin' }],
  };
}

function renderTeam(client: ReturnType<typeof makeApi>, path = '/team') {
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

function member(participantId: string, role = 'member'): ProjectMember {
  return {
    participant_id: participantId,
    scope_kind: 'project',
    scope_id: 'p1',
    role,
    archived: false,
    created_at: null,
  };
}

function teamClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    getMe: vi.fn().mockResolvedValue(adminSession()),
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    listProjectMembers: vi.fn().mockResolvedValue([member(testParticipant.id, 'owner')]),
    listColleagues: vi.fn().mockResolvedValue([makeColleague()]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('global team page', () => {
  it('renders AI colleague and human cards with project roles', async () => {
    renderTeam(teamClient());

    expect(await screen.findByRole('heading', { name: ru['tg.title'] })).toBeInTheDocument();
    const cards = screen.getByTestId('team-cards');
    expect(cards).toHaveTextContent('Alice');
    expect(cards).toHaveTextContent('@alice');
    expect(cards).toHaveTextContent(ru['colleagues.role.developer']);
    // Модель на основной карточке не показывается.
    expect(cards).not.toHaveTextContent(ru['models.displayName']);
    expect(cards).toHaveTextContent('Owner');
    // Проекты участника резолвятся по membership (загрузка членства асинхронна).
    expect(await within(cards).findByText('Alpha')).toBeInTheDocument();
  });

  it('filters tabs by people, AI and archive, and searches', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          {
            ...testParticipant,
            id: '33333333-3333-3333-3333-333333333333',
            handle: 'gone',
            display_name: 'Gone',
            archived: true,
          },
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    await within(cards).findByText('Alice');

    await user.click(screen.getByRole('tab', { name: ru['tg.tabHumans'] }));
    expect(within(cards).getByText('Owner')).toBeInTheDocument();
    expect(within(cards).queryByText('Alice')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['tg.tabAi'] }));
    expect(within(cards).getByText('Alice')).toBeInTheDocument();
    expect(within(cards).queryByText('Owner')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['tg.tabArchive'] }));
    expect(within(cards).getByText('Gone')).toBeInTheDocument();
    expect(within(cards).queryByText('Alice')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['tg.tabAll'] }));
    const search = screen.getByLabelText(ru['tg.search']);
    await user.type(search, 'alice');
    expect(within(cards).getByText('Alice')).toBeInTheDocument();
    expect(within(cards).queryByText('Owner')).not.toBeInTheDocument();
  });

  it('switches to the table view with all columns', async () => {
    const user = userEvent.setup();
    renderTeam(teamClient());

    await screen.findByText('Alice');
    await user.click(screen.getByRole('button', { name: ru['tg.table'] }));

    const table = screen.getByRole('table', { name: ru['tg.title'] });
    expect(table).toHaveTextContent('Alice');
    expect(table).toHaveTextContent('@alice');
    expect(table).toHaveTextContent(ru['colleagues.role.developer']);
    expect(table).toHaveTextContent(ru['tg.colProjects']);
  });

  it('opens the colleague panel by clicking the card', async () => {
    const user = userEvent.setup();
    const getColleague = vi.fn().mockResolvedValue(makeColleague());
    renderTeam(teamClient({ getColleague }), '/team');

    const card = await screen.findByRole('button', {
      name: `${ru['tg.openProfile']}: Alice`,
    });
    await user.click(card);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'colleague');
    expect(getColleague).toHaveBeenCalledWith('col1');
    // Панель коллеги загрузила профиль: имя в заголовке панели.
    await waitFor(() => {
      const headings = within(drawer).getAllByRole('heading', { name: /Alice/ });
      expect(headings.length).toBeGreaterThan(0);
    });
  });

  it('keeps colleagues visible with an honest note when the participant list is denied', async () => {
    renderTeam(
      teamClient({
        listParticipants: vi
          .fn()
          .mockRejectedValue(new Error('denied')),
      }),
    );

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText(ru['tg.participantsDenied'])).toBeInTheDocument();
    const cards = screen.getByTestId('team-cards');
    expect(within(cards).queryByText('Owner')).not.toBeInTheDocument();
  });

  it('shows an honest denial instead of the create button for a non-admin', async () => {
    renderTeam(
      teamClient({
        getMe: vi.fn().mockResolvedValue(testMe),
      }),
    );

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['tg.createAi'] }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(ru['tg.createAiDenied'])).toBeInTheDocument();
  });  it('honestly requires a model before offering the create form', async () => {
    renderTeam(
      teamClient({
        listModelConfigs: vi.fn().mockResolvedValue([]),
      }),
    );

    expect(await screen.findByTestId('tg-no-models')).toHaveTextContent(
      ru['tg.noModels'],
    );
    expect(
      screen.queryByRole('button', { name: ru['tg.createAi'] }),
    ).not.toBeInTheDocument();
  });

  it('creates an AI colleague with the generated persona and opens the profile', async () => {
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ id: 'col-new', name: 'Эмма', handle: 'emma' }));
    renderTeam(
      teamClient({
        createColleague,
        // Панель профиля перечитывает созданного коллеги по его id.
        getColleague: vi.fn((id: string) =>
          Promise.resolve(makeColleague({ id, name: 'Эмма', handle: 'emma' })),
        ),
      }),
    );

    await user.click(await screen.findByRole('button', { name: ru['tg.createAi'] }));

    const dialog = await screen.findByRole('dialog', { name: ru['tg.createTitle'] });
    // Персона согласована: имя, род, handle и тексты заполнены.
    const nameInput = within(dialog).getByLabelText(ru['colleagues.name']) as HTMLInputElement;
    expect(nameInput.value.length).toBeGreaterThan(0);
    const preview = within(dialog).getByTestId('tg-persona-preview') as HTMLTextAreaElement;
    expect(preview.value).toContain(ru['tg.legendLabel']);
    expect(preview.value).toContain(ru['tg.traits']);

    // Правка имени не стирается сменой рода (без молчаливой перезаписи).
    await user.clear(nameInput);
    await user.type(nameInput, 'Моё имя');
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.gender']),
      'female',
    );
    expect(
      within(dialog).getByLabelText(ru['colleagues.name']) as HTMLInputElement,
    ).toHaveValue('Моё имя');
    // Предложение перегенерации показано, правки можно оставить.
    expect(within(dialog).getByTestId('tg-gender-note')).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('button', { name: ru['tg.genderKeep'] }),
    );
    expect(
      within(dialog).queryByTestId('tg-gender-note'),
    ).not.toBeInTheDocument();

    // Кнопка «Сгенерировать заново» пересобирает персону целиком.
    await user.click(within(dialog).getByRole('button', { name: ru['tg.regenerate'] }));
    expect(
      (within(dialog).getByLabelText(ru['colleagues.name']) as HTMLInputElement).value,
    ).not.toBe('Моё имя');

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.persona_text).toContain(`${ru['tg.legendLabel']}:`);
    expect(body.persona_text).toContain(`${ru['tg.traits']}:`);
    expect(body.model_config_id).toBe('cfg1');
    // После успеха открывается профиль созданного коллеги.
    await waitFor(() =>
      expect(screen.getByTestId('entity-drawer')).toHaveAttribute(
        'data-entity-id',
        'col-new',
      ),
    );
  });

  it('surfaces a server-side creation failure honestly', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        createColleague: vi.fn().mockRejectedValue(new Error('boom')),
      }),
    );

    await user.click(await screen.findByRole('button', { name: ru['tg.createAi'] }));
    const dialog = await screen.findByRole('dialog', { name: ru['tg.createTitle'] });
    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    // Форма остаётся открытой: фиктивного успеха нет.
    expect(screen.getByRole('dialog', { name: ru['tg.createTitle'] })).toBeInTheDocument();
  });

  it('returns to the team when the colleague panel is closed', async () => {
    const user = userEvent.setup();
    renderTeam(teamClient());

    const card = await screen.findByRole('button', {
      name: `${ru['tg.openProfile']}: Alice`,
    });
    await user.click(card);
    await screen.findByTestId('entity-drawer');
    await user.click(
      screen.getByRole('button', { name: ru['common.close'] }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('heading', { name: ru['tg.title'] })).toBeInTheDocument();
  });
});
