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
  makeProvider,
  testMe,
  testParticipant,
} from '../test-utils';
import type { MeResponse, Participant, ProjectMember } from '../api/types';
import { DASHA_PORTRAIT } from '../shared/ui/portraits';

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
    listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('global team page', () => {
  it('shows one portrait per colleague: participant rows match colleague rows', async () => {
    const dashaParticipant: Participant = {
      id: 'p-dasha',
      handle: 'dasha',
      kind: 'ai',
      display_name: 'Даша',
      archived: false,
    };
    const aliceParticipant: Participant = {
      id: 'p-alice',
      handle: 'alice-2',
      kind: 'ai',
      display_name: 'Alice',
      archived: false,
    };
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({
            id: 'col-dasha',
            name: 'Даша',
            handle: 'dasha',
            role: 'system_secretary',
            participant_id: 'p-dasha',
          }),
          makeColleague({
            id: 'col-alice',
            name: 'Alice',
            handle: 'alice-2',
            portrait_path: '/portraits/alice.webp',
            participant_id: 'p-alice',
          }),
        ]),
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          dashaParticipant,
          aliceParticipant,
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');

    // Даша-участник получает постоянный портрет Даши, а не библиотечный.
    const dashaAvatars = within(cards).getAllByRole('img', { name: 'Даша' });
    expect(dashaAvatars.length).toBe(2);
    dashaAvatars.forEach((avatar) => {
      expect(avatar.querySelector('img')).toHaveAttribute('src', DASHA_PORTRAIT);
    });

    // Портрет участника совпадает с портретом его коллеги (portrait_path).
    const aliceAvatars = within(cards).getAllByRole('img', { name: 'Alice' });
    expect(aliceAvatars.length).toBe(2);
    aliceAvatars.forEach((avatar) => {
      expect(avatar.querySelector('img')).toHaveAttribute(
        'src',
        '/portraits/alice.webp',
      );
    });

    // Человек остаётся монограммой, даже если рядом есть коллеги.
    const ownerAvatar = within(cards).getByRole('img', { name: 'Owner' });
    expect(ownerAvatar.querySelector('img')).toBeNull();
  });

  it('renders AI colleague and human cards with project roles', async () => {
    renderTeam(teamClient());

    expect(await screen.findByRole('heading', { name: ru['tg.title'] })).toBeInTheDocument();
    const cards = screen.getByTestId('team-cards');
    expect(cards).toHaveTextContent('Alice');
    expect(cards).toHaveTextContent('@alice');
    expect(cards).toHaveTextContent(ru['colleagues.role.developer']);
    // Тип коллеги показывается маленьким чипом.
    expect(
      within(cards).getAllByText(ru['tg.kindBadgeInternal']).length,
    ).toBeGreaterThan(0);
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
    // Колонка «Тип» различает внутреннего и внешнего ИИ-коллегу.
    expect(table).toHaveTextContent(ru['tg.kindAiInternal']);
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
  });

  it('honestly warns about missing models but still allows the external kind', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listModelConfigs: vi.fn().mockResolvedValue([]),
      }),
    );

    expect(await screen.findByTestId('tg-no-models')).toHaveTextContent(
      ru['tg.noModels'],
    );
    // Внешний коллега создаётся без модели, поэтому кнопка остаётся
    // доступной; блокируется только внутренний тип (ADR-057).
    await user.click(
      screen.getByRole('button', { name: ru['tg.createAi'] }),
    );
    const dialog = await screen.findByRole('dialog', { name: ru['tg.createTitle'] });
    // Внутренний тип по умолчанию: без модели создание блокируется честно.
    expect(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    ).toBeDisabled();
    // Переключение на внешний тип открывает создание без модели.
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.colleagueKind']),
      'external',
    );
    expect(within(dialog).getByTestId('tg-external-note')).toHaveTextContent(
      ru['tg.externalNote'],
    );
    expect(
      within(dialog).queryByLabelText(ru['colleagues.model']),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    ).toBeEnabled();
  });

  it('creates an external colleague without a model or persona', async () => {
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(
        makeColleague({ id: 'col-ext', kind: 'external', participant_id: 'p-ext' }),
      );
    renderTeam(
      teamClient({
        createColleague,
        getColleague: vi.fn((id: string) =>
          Promise.resolve(
            makeColleague({ id, kind: 'external', participant_id: 'p-ext' }),
          ),
        ),
      }),
    );

    await user.click(await screen.findByRole('button', { name: ru['tg.createAi'] }));
    const dialog = await screen.findByRole('dialog', { name: ru['tg.createTitle'] });
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.colleagueKind']),
      'external',
    );
    // Поля модели, температуры и персоны для внешнего типа не показываются.
    expect(
      within(dialog).queryByLabelText(ru['colleagues.model']),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByTestId('tg-persona-preview'),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByLabelText(ru['tg.gender']),
    ).not.toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('external');
    expect(body.model_config_id).toBeNull();
    expect(body.persona_text).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('entity-drawer')).toHaveAttribute(
        'data-entity-id',
        'col-ext',
      ),
    );
  });

  it('offers only active models in the create form', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listModelConfigs: vi.fn().mockResolvedValue([
          makeConfig(),
          makeConfig({
            id: 'cfg-off',
            model_id: 'glm-5.4',
            display_name: 'GLM 5.4',
            is_enabled: false,
          }),
        ]),
      }),
    );

    await user.click(await screen.findByRole('button', { name: ru['tg.createAi'] }));
    const select = screen.getByLabelText(ru['colleagues.model']) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'Qwen (qwen4-35b-a3b)',
    ]);
    expect(select.value).toBe('cfg1');
  });

  it('blocks internal creation but allows external when the provider is disabled', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listModelProviders: vi
          .fn()
          .mockResolvedValue([makeProvider({ is_enabled: false })]),
      }),
    );

    expect(await screen.findByTestId('tg-no-active-models')).toHaveTextContent(
      ru['tg.noActiveModels'],
    );
    await user.click(screen.getByRole('button', { name: ru['tg.createAi'] }));
    const dialog = within(await screen.findByRole('dialog', { name: ru['tg.createTitle'] }));
    expect(within(dialog.getByLabelText(ru['colleagues.model'])).queryAllByRole('option')).toHaveLength(0);
    expect(dialog.getByRole('button', {name: ru['common.create']})).toBeDisabled();
    await user.selectOptions(dialog.getByLabelText(ru['tg.colleagueKind']), 'external');
    expect(dialog.getByRole('button', {name: ru['common.create']})).toBeEnabled();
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
