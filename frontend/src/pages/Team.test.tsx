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
  makeConfig,
  makeProject,
  makeProvider,
  testMe,
  testParticipant,
} from '../test-utils';
import type { MeResponse, Participant, ProjectMember } from '../api/types';
import type { PersonaGender } from '../app/personaGenerator';
import {
  COLLEAGUE_PORTRAITS,
  DASHA_PORTRAIT,
  FEMALE_PORTRAITS,
  MALE_PORTRAITS,
  portraitForNewColleague,
} from '../shared/ui/portraits';

// Списки из personaGenerator (не экспортируются): имена всегда согласованы с родом.
const FEMALE_NAMES = ['Эмма', 'Алиса', 'Елена', 'Ника', 'Вера', 'Софья', 'Мира', 'Даря'];
const MALE_NAMES = ['Марк', 'Оливер', 'Тимур', 'Артём', 'Виктор', 'Лев', 'Глеб', 'Данила'];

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

function colleagueCard(cards: HTMLElement, name: string): HTMLElement {
  return within(cards).getByRole('button', {
    name: `${ru['tg.openProfile']}: ${name}`,
  });
}

async function openCreateDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: ru['tg.createAi'] }));
  return screen.findByRole('dialog', { name: ru['tg.createTitle'] });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('global team page', () => {
  it('shows a colleague once: the linked participant is not a second row', async () => {
    const dashaParticipant: Participant = {
      id: 'p-dasha',
      handle: 'ai_dasha',
      kind: 'ai',
      display_name: 'Даша',
      archived: false,
      colleague_id: 'col-dasha',
    };
    const aliceParticipant: Participant = {
      id: 'p-alice',
      handle: 'ai_alice-2',
      kind: 'ai',
      display_name: 'Alice',
      archived: false,
      colleague_id: 'col-alice',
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

    // Одна карточка на коллегу: участник с colleague_id не дублирует строку.
    const dashaAvatars = within(cards).getAllByRole('img', { name: 'Даша' });
    expect(dashaAvatars).toHaveLength(1);
    expect(dashaAvatars[0].querySelector('img')).toHaveAttribute('src', DASHA_PORTRAIT);

    // Портрет — портрет коллеги (portrait_path), handle — коллеги, не технический.
    const aliceAvatars = within(cards).getAllByRole('img', { name: 'Alice' });
    expect(aliceAvatars).toHaveLength(1);
    expect(aliceAvatars[0].querySelector('img')).toHaveAttribute(
      'src',
      '/portraits/alice.webp',
    );
    expect(within(cards).getByText('@alice-2')).toBeInTheDocument();
    expect(within(cards).queryByText('@ai_alice-2')).not.toBeInTheDocument();
    expect(within(cards).queryByText('@ai_dasha')).not.toBeInTheDocument();

    // Человек остаётся строкой-участником с монограммой; всего три строки.
    const ownerAvatar = within(cards).getByRole('img', { name: 'Owner' });
    expect(ownerAvatar.querySelector('img')).toBeNull();
    expect(
      within(cards).getAllByRole('button', { name: new RegExp(`^${ru['tg.openProfile']}:`) }),
    ).toHaveLength(2);
    expect(within(cards).getAllByRole('listitem')).toHaveLength(1);
  });

  it('does not merge rows by name or handle without an explicit link', async () => {
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({ id: 'col-alice', name: 'Alice', handle: 'alice', participant_id: null }),
        ]),
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          {
            // Совпадает именем, но без colleague_id: это отдельная строка.
            id: 'p-other',
            handle: 'alice',
            kind: 'ai',
            display_name: 'Alice',
            archived: false,
            colleague_id: null,
          },
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    expect(within(cards).getAllByRole('img', { name: 'Alice' })).toHaveLength(2);
    expect(within(cards).getAllByText('@alice')).toHaveLength(2);
  });

  it('renders AI colleague and human cards with project roles', async () => {
    renderTeam(teamClient());

    expect(await screen.findByRole('heading', { name: ru['tg.title'] })).toBeInTheDocument();
    const cards = screen.getByTestId('team-cards');
    expect(cards).toHaveTextContent('Alice');
    expect(cards).toHaveTextContent('@alice');
    expect(cards).toHaveTextContent(ru['colleagues.role.developer']);
    // Тип коллеги показывается маленьким чипом, статус — тремя состояниями.
    expect(
      within(cards).getAllByText(ru['tg.kindBadgeInternal']).length,
    ).toBeGreaterThan(0);
    expect(
      within(colleagueCard(cards, 'Alice')).getByTestId('colleague-status'),
    ).toHaveTextContent(ru['colleagues.status.active']);
    // Модель на основной карточке не показывается.
    expect(cards).not.toHaveTextContent(ru['models.displayName']);
    expect(cards).toHaveTextContent('Owner');
    // Проекты участника резолвятся по membership (загрузка членства асинхронна).
    expect(await within(cards).findByText('Alpha')).toBeInTheDocument();
    // У colleagues без участника проектов нет — честно.
    expect(
      within(colleagueCard(cards, 'Alice')).getAllByText(ru['tg.noProjects']).length,
    ).toBeGreaterThan(0);
  });

  it('resolves colleague projects by participant_id, never by colleague id', async () => {
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({ id: 'col-alice', name: 'Alice', handle: 'alice', participant_id: 'p-alice' }),
          makeColleague({ id: 'col-bob', name: 'Bob', handle: 'bob', participant_id: null }),
          // id коллеги совпадает с участником проекта, но связи нет.
          makeColleague({ id: testParticipant.id, name: 'Eve', handle: 'eve', participant_id: null }),
        ]),
        listProjectMembers: vi.fn().mockResolvedValue([
          member(testParticipant.id, 'owner'),
          member('p-alice', 'admin'),
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    const alice = colleagueCard(cards, 'Alice');
    expect(await within(alice).findByText('Alpha')).toBeInTheDocument();
    expect(within(alice).getByTestId('row-projects')).toHaveTextContent(
      `Alpha · ${ru['team.roleAdmin']}`,
    );
    expect(within(colleagueCard(cards, 'Bob')).getByText(ru['tg.noProjects'])).toBeInTheDocument();
    expect(within(colleagueCard(cards, 'Eve')).getByText(ru['tg.noProjects'])).toBeInTheDocument();
  });

  it('shows external model and harness on an external colleague card', async () => {
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({
            kind: 'external',
            participant_id: 'p-ext',
            external_model: 'gpt-5',
            external_harness: 'codex-cli',
          }),
        ]),
      }),
    );

    const cards = await screen.findByTestId('team-cards');
    const card = colleagueCard(cards, 'Alice');
    expect(within(card).getByTestId('colleague-external-info')).toHaveTextContent(
      'gpt-5 · codex-cli',
    );
    expect(within(card).getByTestId('colleague-kind-external')).toHaveTextContent(
      ru['tg.kindBadgeExternal'],
    );
  });

  it('filters tabs by people, AI and archive, and searches', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague(),
          makeColleague({ id: 'col2', name: 'Rob', handle: 'rob', status: 'disabled' }),
          makeColleague({
            id: 'col3',
            name: 'Vera',
            handle: 'vera',
            status: 'archived',
            archived: true,
          }),
        ]),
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

    // «Все»: неархивные коллеги (активные и отключённые) и неархивные люди.
    expect(within(cards).getByText('Owner')).toBeInTheDocument();
    expect(within(cards).getByText('Rob')).toBeInTheDocument();
    expect(within(cards).queryByText('Vera')).not.toBeInTheDocument();
    expect(within(cards).queryByText('Gone')).not.toBeInTheDocument();
    expect(
      within(colleagueCard(cards, 'Rob')).getByTestId('colleague-status'),
    ).toHaveTextContent(ru['colleagues.status.disabled']);

    await user.click(screen.getByRole('tab', { name: ru['tg.tabHumans'] }));
    expect(within(cards).getByText('Owner')).toBeInTheDocument();
    expect(within(cards).queryByText('Alice')).not.toBeInTheDocument();

    // «ИИ»: неархивные коллеги — и активные, и отключённые.
    await user.click(screen.getByRole('tab', { name: ru['tg.tabAi'] }));
    expect(within(cards).getByText('Alice')).toBeInTheDocument();
    expect(within(cards).getByText('Rob')).toBeInTheDocument();
    expect(within(cards).queryByText('Owner')).not.toBeInTheDocument();

    // «Архив»: архивные коллеги и архивные люди; отключённый — не архивный.
    await user.click(screen.getByRole('tab', { name: ru['tg.tabArchive'] }));
    expect(within(cards).getByText('Gone')).toBeInTheDocument();
    expect(
      within(colleagueCard(cards, 'Vera')).getByTestId('colleague-status'),
    ).toHaveTextContent(ru['colleagues.status.archived']);
    expect(within(cards).queryByText('Rob')).not.toBeInTheDocument();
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
    // Колонка «Статус» — три состояния; коллега без участника — без проектов.
    expect(table).toHaveTextContent(ru['colleagues.status.active']);
    expect(table).toHaveTextContent(ru['tg.noProjects']);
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

  it('opens disabled and archived colleagues by click like active ones', async () => {
    const user = userEvent.setup();
    const colleagues = [
      makeColleague({
        id: 'col2',
        name: 'Rob',
        handle: 'rob',
        status: 'disabled',
        participant_id: 'p-rob',
      }),
      makeColleague({
        id: 'col3',
        name: 'Vera',
        handle: 'vera',
        status: 'archived',
        archived: true,
        participant_id: 'p-vera',
      }),
    ];
    const getColleague = vi.fn((id: string) =>
      Promise.resolve(colleagues.find((colleague) => colleague.id === id) ?? colleagues[0]),
    );
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue(colleagues),
        listParticipants: vi.fn().mockResolvedValue([
          testParticipant,
          { ...testParticipant, id: 'p-rob', handle: 'ai_rob', display_name: 'Rob', colleague_id: 'col2' },
          { ...testParticipant, id: 'p-vera', handle: 'ai_vera', display_name: 'Vera', colleague_id: 'col3' },
        ]),
        getColleague,
      }),
    );

    await user.click(await screen.findByRole('button', { name: `${ru['tg.openProfile']}: Rob` }));
    await waitFor(() =>
      expect(screen.getByTestId('entity-drawer')).toHaveAttribute('data-entity-id', 'col2'),
    );
    expect(getColleague).toHaveBeenCalledWith('col2');
    await user.click(screen.getByRole('button', { name: ru['common.close'] }));
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );

    // Архивная карточка доступна на вкладке «Архив» и тоже открывается.
    await user.click(screen.getByRole('tab', { name: ru['tg.tabArchive'] }));
    await user.click(await screen.findByRole('button', { name: `${ru['tg.openProfile']}: Vera` }));
    await waitFor(() =>
      expect(screen.getByTestId('entity-drawer')).toHaveAttribute('data-entity-id', 'col3'),
    );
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
    // Служебное восстановление связей — только админу.
    expect(
      screen.queryByRole('button', { name: ru['tg.repairLinks'] }),
    ).not.toBeInTheDocument();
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
    const select = within(dialog).getByLabelText(ru['colleagues.model']) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      ru['colleagues.modelNoneAvailable'],
    ]);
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
    expect(within(dialog).getByText(ru['colleagues.externalFieldsHint'])).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('external');
    expect(body.model_config_id).toBeNull();
    expect(body.persona_text).toBeNull();
    // Пустые справочные поля не отправляются.
    expect(body).not.toHaveProperty('external_model');
    expect(body).not.toHaveProperty('external_harness');
    await waitFor(() =>
      expect(screen.getByTestId('entity-drawer')).toHaveAttribute(
        'data-entity-id',
        'col-ext',
      ),
    );
  });

  it('sends optional external model and harness for an external colleague', async () => {
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(
        makeColleague({
          id: 'col-ext',
          kind: 'external',
          participant_id: 'p-ext',
          external_model: 'gpt-5',
          external_harness: 'codex-cli',
        }),
      );
    renderTeam(
      teamClient({
        createColleague,
        getColleague: vi.fn((id: string) =>
          Promise.resolve(makeColleague({ id, kind: 'external', participant_id: 'p-ext' })),
        ),
      }),
    );

    const dialog = await openCreateDialog(user);
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.colleagueKind']),
      'external',
    );
    await user.type(
      within(dialog).getByLabelText(ru['colleagues.externalModel']),
      'gpt-5',
    );
    await user.type(
      within(dialog).getByLabelText(ru['colleagues.externalHarness']),
      'codex-cli',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    expect(createColleague).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'external',
        external_model: 'gpt-5',
        external_harness: 'codex-cli',
      }),
    );
  });

  it('shows every configured model; unavailable ones are disabled with a reason', async () => {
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
          makeConfig({
            id: 'cfg-orphan',
            provider_id: 'prov-x',
            model_id: 'llama-3',
            display_name: 'Llama 3',
          }),
          makeConfig({
            id: 'cfg-consent',
            provider_id: 'prov-plan',
            model_id: 'gpt-5',
            display_name: 'GPT 5',
          }),
          makeConfig({
            id: 'cfg-account',
            provider_id: 'prov-plan-ok',
            model_id: 'gpt-5-mini',
            display_name: 'GPT 5 mini',
          }),
          makeConfig({
            id: 'cfg-provider-off',
            provider_id: 'prov-off',
            model_id: 'mistral',
            display_name: 'Mistral',
          }),
        ]),
        listModelProviders: vi.fn().mockResolvedValue([
          makeProvider(),
          makeProvider({
            id: 'prov-plan',
            name: 'ChatGPT Plan',
            kind: 'chatgpt_plan',
            shared_consent: false,
            account_connected: false,
          }),
          makeProvider({
            id: 'prov-plan-ok',
            name: 'ChatGPT Plan',
            kind: 'chatgpt_plan',
            shared_consent: true,
            account_connected: false,
          }),
          makeProvider({ id: 'prov-off', name: 'Old', is_enabled: false }),
        ]),
      }),
    );

    const dialog = await openCreateDialog(user);
    const select = within(dialog).getByLabelText(ru['colleagues.model']) as HTMLSelectElement;
    const options = Array.from(select.options);
    // Ничего не скрыто молча: причина видна в тексте опции.
    expect(options.map((option) => option.textContent)).toEqual([
      'Qwen (qwen4-35b-a3b)',
      `GLM 5.4 (glm-5.4) — ${ru['models.unavailable.model_disabled']}`,
      `Llama 3 (llama-3) — ${ru['models.unavailable.provider_missing']}`,
      `GPT 5 (gpt-5) — ${ru['models.unavailable.consent_required']}`,
      `GPT 5 mini (gpt-5-mini) — ${ru['models.unavailable.account_not_connected']}`,
      `Mistral (mistral) — ${ru['models.unavailable.provider_disabled']}`,
    ]);
    expect(options.map((option) => option.disabled)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    // По умолчанию подставляется только доступная модель.
    expect(select.value).toBe('cfg1');
    expect(screen.queryByTestId('tg-no-active-models')).not.toBeInTheDocument();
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
    const dialog = await openCreateDialog(user);
    const select = within(dialog).getByLabelText(ru['colleagues.model']) as HTMLSelectElement;
    // Модель не исчезает: она показана заблокированной с причиной.
    const options = Array.from(select.options);
    expect(options.map((option) => option.textContent)).toEqual([
      ru['colleagues.modelNoneAvailable'],
      `Qwen (qwen4-35b-a3b) — ${ru['models.unavailable.provider_disabled']}`,
    ]);
    expect(options[1].disabled).toBe(true);
    expect(select.value).toBe('');
    expect(within(dialog).getByRole('button', { name: ru['common.create'] })).toBeDisabled();
    await user.selectOptions(within(dialog).getByLabelText(ru['tg.colleagueKind']), 'external');
    expect(within(dialog).getByRole('button', { name: ru['common.create'] })).toBeEnabled();
  });

  it('does not turn a provider load failure into an empty model list', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        listModelProviders: vi.fn().mockRejectedValue(new Error('providers down')),
      }),
    );

    // Ошибка провайдеров показана отдельно от списка моделей.
    expect(await screen.findByTestId('tg-providers-error')).toHaveTextContent(
      `${ru['models.providersLoadError']} providers down`,
    );
    const dialog = await openCreateDialog(user);
    const select = within(dialog).getByLabelText(ru['colleagues.model']) as HTMLSelectElement;
    const options = Array.from(select.options);
    expect(options.map((option) => option.textContent)).toEqual([
      ru['colleagues.modelNoneAvailable'],
      `Qwen (qwen4-35b-a3b) — ${ru['models.unavailable.providers_unavailable']}`,
    ]);
    expect(options[1].disabled).toBe(true);
    expect(within(dialog).getByRole('button', { name: ru['common.create'] })).toBeDisabled();
    // Внешний коллега создаётся и без провайдеров.
    await user.selectOptions(within(dialog).getByLabelText(ru['tg.colleagueKind']), 'external');
    expect(within(dialog).getByRole('button', { name: ru['common.create'] })).toBeEnabled();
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

    const dialog = await openCreateDialog(user);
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

  it('shows a real library portrait in the create form instead of a monogram', async () => {
    const user = userEvent.setup();
    renderTeam(teamClient());

    const dialog = await openCreateDialog(user);
    // Аватар в форме рисует <img> из библиотеки, а не монограмму.
    const img = within(dialog).getByRole('img').querySelector('img');
    expect(img).not.toBeNull();
    const src = img?.getAttribute('src') ?? '';
    expect(COLLEAGUE_PORTRAITS).toContain(src);

    // Портрет детерминирован ключом (handle, иначе имя) и родом формы —
    // как при сохранении (UX-01.3).
    const handleInput = within(dialog).getByLabelText(
      ru['colleagues.handle'],
    ) as HTMLInputElement;
    const nameInput = within(dialog).getByLabelText(
      ru['colleagues.name'],
    ) as HTMLInputElement;
    const genderSelect = within(dialog).getByLabelText(
      ru['tg.gender'],
    ) as HTMLSelectElement;
    const gender = genderSelect.value as PersonaGender;
    expect(src).toBe(
      portraitForNewColleague(
        handleInput.value.trim() || nameInput.value.trim() || 'new',
        gender,
      ),
    );
    expect(
      gender === 'female' ? FEMALE_PORTRAITS : MALE_PORTRAITS,
    ).toContain(src);
  });

  it('recomputes the form portrait when the persona is regenerated', async () => {
    const user = userEvent.setup();
    renderTeam(teamClient());

    const dialog = await openCreateDialog(user);
    await user.click(
      within(dialog).getByRole('button', { name: ru['tg.regenerate'] }),
    );

    // Новый handle → новый ключ → соответствующий портрет библиотеки.
    const handleInput = within(dialog).getByLabelText(
      ru['colleagues.handle'],
    ) as HTMLInputElement;
    const nameInput = within(dialog).getByLabelText(
      ru['colleagues.name'],
    ) as HTMLInputElement;
    const genderSelect = within(dialog).getByLabelText(
      ru['tg.gender'],
    ) as HTMLSelectElement;
    const img = within(dialog).getByRole('img').querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe(
      portraitForNewColleague(
        handleInput.value.trim() || nameInput.value.trim() || 'new',
        genderSelect.value as PersonaGender,
      ),
    );
  });

  it('saves the shown portrait as portrait_path for an internal colleague', async () => {
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ id: 'col-new' }));
    renderTeam(
      teamClient({
        createColleague,
        getColleague: vi.fn((id: string) => Promise.resolve(makeColleague({ id }))),
      }),
    );

    const dialog = await openCreateDialog(user);
    const shownSrc =
      within(dialog).getByRole('img').querySelector('img')?.getAttribute('src') ??
      '';
    expect(shownSrc).not.toBe('');

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );
    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('internal');
    // Сохранённый путь совпадает с портретом, показанным в форме.
    expect(body.portrait_path).toBe(shownSrc);
  });

  it('shows a form portrait strictly matching the selected gender field', async () => {
    // UX-01.3 (a): src аватара ∈ FEMALE/MALE строго по полю «Род» формы.
    const user = userEvent.setup();
    renderTeam(teamClient());

    const dialog = await openCreateDialog(user);
    const img = () =>
      within(dialog).getByRole('img').querySelector('img')?.getAttribute('src') ?? '';
    const key = () => {
      const handleInput = within(dialog).getByLabelText(
        ru['colleagues.handle'],
      ) as HTMLInputElement;
      const nameInput = within(dialog).getByLabelText(
        ru['colleagues.name'],
      ) as HTMLInputElement;
      return handleInput.value.trim() || nameInput.value.trim() || 'new';
    };
    const genderSelect = within(dialog).getByLabelText(
      ru['tg.gender'],
    ) as HTMLSelectElement;

    const initialGender = genderSelect.value as PersonaGender;
    expect(img()).toBe(portraitForNewColleague(key(), initialGender));
    expect(initialGender === 'female' ? FEMALE_PORTRAITS : MALE_PORTRAITS).toContain(img());

    // Смена рода сразу ведёт портрет за выбранным родом, имя не трогает.
    const nameInput = within(dialog).getByLabelText(
      ru['colleagues.name'],
    ) as HTMLInputElement;
    const nameBefore = nameInput.value;
    const otherGender: PersonaGender = initialGender === 'female' ? 'male' : 'female';
    await user.selectOptions(genderSelect, otherGender);
    expect(img()).toBe(portraitForNewColleague(key(), otherGender));
    expect(otherGender === 'female' ? FEMALE_PORTRAITS : MALE_PORTRAITS).toContain(img());
    expect(nameInput.value).toBe(nameBefore);
  });

  it('regenerates the persona per gender with a matching half of the library', async () => {
    // UX-01.3 (b): «Она» → женское имя и женский портрет; «Он» → мужские.
    const user = userEvent.setup();
    renderTeam(teamClient());

    const dialog = await openCreateDialog(user);
    const nameInput = () =>
      within(dialog).getByLabelText(ru['colleagues.name']) as HTMLInputElement;
    const img = () =>
      within(dialog).getByRole('img').querySelector('img')?.getAttribute('src') ?? '';
    const genderSelect = within(dialog).getByLabelText(
      ru['tg.gender'],
    ) as HTMLSelectElement;

    await user.selectOptions(genderSelect, 'female');
    await user.click(
      within(dialog).getByRole('button', { name: ru['tg.genderRegenerate'] }),
    );
    expect(FEMALE_NAMES).toContain(nameInput().value);
    expect(FEMALE_PORTRAITS).toContain(img());

    await user.selectOptions(genderSelect, 'male');
    await user.click(
      within(dialog).getByRole('button', { name: ru['tg.genderRegenerate'] }),
    );
    expect(MALE_NAMES).toContain(nameInput().value);
    expect(MALE_PORTRAITS).toContain(img());
  });

  it('saves the shown portrait for a female colleague as portrait_path', async () => {
    // UX-01.3 (c): portrait_path в теле создания равен показанному src.
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ id: 'col-new' }));
    renderTeam(
      teamClient({
        createColleague,
        getColleague: vi.fn((id: string) => Promise.resolve(makeColleague({ id }))),
      }),
    );

    const dialog = await openCreateDialog(user);
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.gender']),
      'female',
    );
    const shownSrc =
      within(dialog).getByRole('img').querySelector('img')?.getAttribute('src') ?? '';
    expect(FEMALE_PORTRAITS).toContain(shownSrc);

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );
    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('internal');
    expect(body.portrait_path).toBe(shownSrc);
  });

  it('saves the shown portrait for a male colleague as portrait_path', async () => {
    const user = userEvent.setup();
    const createColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ id: 'col-new' }));
    renderTeam(
      teamClient({
        createColleague,
        getColleague: vi.fn((id: string) => Promise.resolve(makeColleague({ id }))),
      }),
    );

    const dialog = await openCreateDialog(user);
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.gender']),
      'male',
    );
    const shownSrc =
      within(dialog).getByRole('img').querySelector('img')?.getAttribute('src') ?? '';
    expect(MALE_PORTRAITS).toContain(shownSrc);

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );
    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('internal');
    expect(body.portrait_path).toBe(shownSrc);
  });

  it('sends portrait_path for an external colleague too', async () => {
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
          Promise.resolve(makeColleague({ id, kind: 'external', participant_id: 'p-ext' })),
        ),
      }),
    );

    const dialog = await openCreateDialog(user);
    // Род выбирается для внутреннего типа; после смены типа он сохраняется
    // в форме и продолжает определять портрет (UX-01.3).
    const genderSelect = within(dialog).getByLabelText(
      ru['tg.gender'],
    ) as HTMLSelectElement;
    const gender = genderSelect.value as PersonaGender;
    await user.selectOptions(
      within(dialog).getByLabelText(ru['tg.colleagueKind']),
      'external',
    );
    const handleInput = within(dialog).getByLabelText(
      ru['colleagues.handle'],
    ) as HTMLInputElement;
    const nameInput = within(dialog).getByLabelText(
      ru['colleagues.name'],
    ) as HTMLInputElement;

    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );
    await waitFor(() => expect(createColleague).toHaveBeenCalledTimes(1));
    const body = createColleague.mock.calls[0][0];
    expect(body.kind).toBe('external');
    expect(body.portrait_path).toBe(
      portraitForNewColleague(
        handleInput.value.trim() || nameInput.value.trim() || 'new',
        gender,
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

    const dialog = await openCreateDialog(user);
    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    expect(await screen.findByText('boom')).toBeInTheDocument();
    // Форма остаётся открытой: фиктивного успеха нет.
    expect(screen.getByRole('dialog', { name: ru['tg.createTitle'] })).toBeInTheDocument();
  });

  it('checks the handle while typing and applies the free suggestion', async () => {
    const user = userEvent.setup();
    const checkColleagueHandle = vi.fn((handle: string) =>
      Promise.resolve(
        handle === 'alice'
          ? { handle, available: false, reason_code: 'handle_taken' as const, suggestion: 'alice-2' }
          : { handle, available: true, reason_code: null, suggestion: null },
      ),
    );
    const createColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ id: 'col-new', handle: 'alice-2' }));
    renderTeam(
      teamClient({
        checkColleagueHandle,
        createColleague,
        getColleague: vi.fn((id: string) => Promise.resolve(makeColleague({ id }))),
      }),
    );

    const dialog = await openCreateDialog(user);
    const handle = within(dialog).getByLabelText(ru['colleagues.handle']) as HTMLInputElement;
    await user.clear(handle);
    await user.type(handle, 'alice');

    // Ранняя проверка: конфликт показан у поля вместе с подсказкой.
    const conflict = await within(dialog).findByTestId('handle-conflict');
    expect(conflict).toHaveTextContent(ru['error.handle_taken']);
    expect(conflict).toHaveTextContent(ru['colleagues.handleSuggestion']);
    expect(conflict).toHaveTextContent('alice-2');
    // debounced-запрос один на введённый handle, не на каждый символ.
    expect(checkColleagueHandle).toHaveBeenCalledTimes(1);
    expect(checkColleagueHandle).toHaveBeenCalledWith('alice');

    await user.click(
      within(conflict).getByRole('button', { name: ru['colleagues.handleApply'] }),
    );
    expect(handle).toHaveValue('alice-2');
    expect(await within(dialog).findByTestId('handle-note')).toHaveTextContent(
      ru['colleagues.handleAvailable'],
    );
    expect(within(dialog).queryByTestId('handle-conflict')).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: ru['common.create'] }));
    await waitFor(() =>
      expect(createColleague).toHaveBeenCalledWith(
        expect.objectContaining({ handle: 'alice-2' }),
      ),
    );
  });

  it('shows a server-side handle conflict at the field with the suggestion', async () => {
    const user = userEvent.setup();
    // Код причины лежит в reasons[0], верхний reason_code общий.
    const createColleague = vi.fn().mockRejectedValue(
      new ApiError(409, 'http_409', 'handle is taken, try alice-2', [
        { reason_code: 'handle_taken' },
      ]),
    );
    renderTeam(teamClient({ createColleague }));

    const dialog = await openCreateDialog(user);
    await user.click(
      within(dialog).getByRole('button', { name: ru['common.create'] }),
    );

    const fieldError = await within(dialog).findByTestId('handle-server-error');
    expect(fieldError).toHaveTextContent(ru['error.handle_taken']);
    expect(fieldError).toHaveTextContent('alice-2');
    // Форма остаётся открытой; общий баннер не дублирует ошибку поля.
    expect(screen.getByRole('dialog', { name: ru['tg.createTitle'] })).toBeInTheDocument();
    expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
  });

  it('offers the participant-link repair only for colleagues without a participant', async () => {
    const user = userEvent.setup();
    const repairColleagueParticipants = vi.fn().mockResolvedValue({
      linked: ['col1'],
      linked_count: 1,
      with_participant: 1,
    });
    renderTeam(teamClient({ repairColleagueParticipants }));

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    // makeColleague() без participant_id — кнопка показана.
    await user.click(await screen.findByRole('button', { name: ru['tg.repairLinks'] }));
    await waitFor(() => expect(repairColleagueParticipants).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('tg-repair-done')).toHaveTextContent(
      `${ru['tg.repairDone']} 1`,
    );
  });

  it('hides the repair button when every colleague already has a participant', async () => {
    renderTeam(
      teamClient({
        listColleagues: vi.fn().mockResolvedValue([
          makeColleague({ participant_id: 'p-alice' }),
        ]),
      }),
    );

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['tg.repairLinks'] }),
    ).not.toBeInTheDocument();
  });

  it('reports a failed participant-link repair as text', async () => {
    const user = userEvent.setup();
    renderTeam(
      teamClient({
        repairColleagueParticipants: vi.fn().mockRejectedValue(new Error('repair denied')),
      }),
    );

    await user.click(await screen.findByRole('button', { name: ru['tg.repairLinks'] }));
    expect(await screen.findByText('repair denied')).toBeInTheDocument();
    expect(screen.queryByTestId('tg-repair-done')).not.toBeInTheDocument();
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
