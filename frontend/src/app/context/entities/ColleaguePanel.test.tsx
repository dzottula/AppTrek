import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../../App';
import { I18nProvider } from '../../../i18n';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { ru } from '../../../i18n/ru';
import {
  makeApi,
  makeColleague,
  makeConfig,
  makeProject,
  makeProvider,
  makeRevision,
  testMe,
  testParticipant,
} from '../../../test-utils';
import type { MeResponse } from '../../../api/types';

function adminSession(): MeResponse {
  return {
    ...testMe,
    memberships: [{ scope_kind: 'instance', scope_id: null, role: 'admin' }],
  };
}

function renderColleague(
  client: ReturnType<typeof makeApi>,
  path = '/colleagues/col1',
) {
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

function panelClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    getMe: vi.fn().mockResolvedValue(adminSession()),
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    listColleagues: vi.fn().mockResolvedValue([makeColleague()]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
    listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    listColleagueRevisions: vi
      .fn()
      .mockResolvedValue([
        makeRevision({ id: 'rev1', revision_number: 1 }),
        makeRevision({
          id: 'rev2',
          revision_number: 2,
          persona_text: 'You are Alice, v2.',
        }),
      ]),
    getColleague: vi.fn().mockResolvedValue(makeColleague()),
    ...overrides,
  });
}

async function openTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('tab', { name }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('colleague panel', () => {
  it('shows the profile tab with identity and honest notes', async () => {
    const client = panelClient();
    renderColleague(client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'colleague');
    // Шапка: имя, handle, роль, статус, монограмма.
    await waitFor(() => {
      expect(
        within(drawer).getByRole('heading', { name: /Alice @alice/ }),
      ).toBeInTheDocument();
    });
    expect(within(drawer).getAllByText(ru['cp.statusActive']).length).toBeGreaterThan(0);
    // Модель не показывается в профиле — только пометка.
    expect(within(drawer).getByText(ru['cp.modelNote'])).toBeInTheDocument();
    expect(within(drawer).queryByText(/Qwen/)).not.toBeInTheDocument();
    expect(within(drawer).getByText('You are Alice.')).toBeInTheDocument();
    // Фон — страница команды (догружается параллельно с панелью).
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: ru['tg.title'], level: 1 }),
      ).toBeInTheDocument();
    });
  });

  it('shows the current revision, history and the ADR-050 note; hides the form from a non-admin', async () => {
    const user = userEvent.setup();
    const addColleagueRevision = vi.fn();
    renderColleague(
      panelClient({
        getMe: vi.fn().mockResolvedValue(testMe),
        addColleagueRevision,
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabConfig']);

    // Явное событие смены конфигурации/модели (ADR-050).
    expect(within(drawer).getByText(ru['cp.newRevisionNote'])).toBeInTheDocument();
    // Текущая ревизия с моделью.
    expect(within(drawer).getAllByText(/Qwen \(qwen4-35b-a3b\)/).length).toBeGreaterThan(0);
    // История ревизий.
    expect(within(drawer).getByText('You are Alice, v2.')).toBeInTheDocument();
    // Не-админу форма недоступна с честным пояснением.
    expect(within(drawer).getByText(ru['cp.newRevisionDenied'])).toBeInTheDocument();
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.newRevision'] }),
    ).not.toBeInTheDocument();
    expect(addColleagueRevision).not.toHaveBeenCalled();
  });

  it('adds an explicit authorized revision as admin', async () => {
    const user = userEvent.setup();
    const addColleagueRevision = vi
      .fn()
      .mockResolvedValue(makeRevision({ id: 'rev3', revision_number: 3 }));
    renderColleague(
      panelClient({
        // Вызовы: маршрут → панель → перечитка после сохранения.
        getColleague: vi
          .fn()
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValue(
            makeColleague({
              revision: makeRevision({
                id: 'rev3',
                revision_number: 3,
                persona_text: 'You are Alice, updated.',
              }),
            }),
          ),
        addColleagueRevision,
      }),
    );

    await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabConfig']);

    await user.click(
      await screen.findByRole('button', { name: ru['cp.newRevision'] }),
    );
    const persona = screen.getByLabelText(ru['cp.persona']);
    await user.clear(persona);
    await user.type(persona, 'You are Alice, updated.');
    await user.click(
      screen.getByRole('button', { name: ru['common.save'] }),
    );

    await waitFor(() =>
      expect(addColleagueRevision).toHaveBeenCalledWith(
        'col1',
        expect.objectContaining({
          persona_text: 'You are Alice, updated.',
          model_config_id: 'cfg1',
        }),
      ),
    );
    // Явное подтверждение и обновлённая текущая ревизия (v3).
    expect(await screen.findByText(ru['cp.revisionSaved'])).toBeInTheDocument();
    expect(screen.getByText('v3')).toBeInTheDocument();
  });

  it('offers only active models in the revision form', async () => {
    const user = userEvent.setup();
    renderColleague(
      panelClient({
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

    await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabConfig']);
    await user.click(
      await screen.findByRole('button', { name: ru['cp.newRevision'] }),
    );
    const select = screen.getByLabelText(ru['cp.revisionModel']) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'Qwen (qwen4-35b-a3b)',
    ]);
  });

  it('disables an active colleague after explicit confirmation', async () => {
    const user = userEvent.setup();
    const disableColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'disabled' }));
    renderColleague(
      panelClient({
        // Вызовы: маршрут → панель → перечитка после отключения.
        getColleague: vi
          .fn()
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValue(makeColleague({ status: 'disabled' })),
        disableColleague,
      }),
    );

    await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabProfile']);

    await user.click(
      await screen.findByRole('button', { name: ru['cp.disable'] }),
    );
    // Подтверждение с последствиями.
    const dialog = await screen.findByRole('dialog', { name: ru['cp.disableTitle'] });
    expect(dialog).toHaveTextContent(/ADR|истори/i);
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.disable'] }),
    );

    await waitFor(() => expect(disableColleague).toHaveBeenCalledWith('col1'));
    expect(await screen.findByText(ru['cp.disabledNote'])).toBeInTheDocument();
  });

  it('keeps the honest empty state for sections without a server API', async () => {
    const user = userEvent.setup();
    renderColleague(panelClient());

    const drawer = await screen.findByTestId('entity-drawer');
    // Ждём фактической загрузки панели (вкладки рендерятся после данных).
    await within(drawer).findByRole('heading', { name: /Alice @alice/ });
    for (const tabKey of [
      ru['cp.tabProjects'],
      ru['cp.tabSkills'],
      ru['cp.tabMemory'],
      ru['cp.tabExperience'],
    ]) {
      await user.click(
        await screen.findByRole('tab', { name: tabKey }),
      );
      expect(await screen.findByText(ru['cp.sectionNotConnected'])).toBeInTheDocument();
    }
    // Фиктивных графиков и рейтингов нет.
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the honest statistics tab with nulls as “no data”', async () => {
    const user = userEvent.setup();
    const getColleagueStats = vi.fn().mockResolvedValue({
      colleague_id: 'col1',
      kind: 'external',
      assignments_total: 2,
      submissions_total: null,
      reviews_total: 1,
      model_runs_total: null,
    });
    renderColleague(
      panelClient({
        getColleague: vi
          .fn()
          .mockResolvedValue(makeColleague({ kind: 'external' })),
        getColleagueStats,
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice @alice/ });
    await openTab(user, ru['cp.tabStats']);

    expect(getColleagueStats).toHaveBeenCalledWith('col1');
    // Реальные счётчики показываются числами, null — «нет данных», не ноль.
    expect(screen.getByText('2')).toBeInTheDocument();
    // Нескольких null-значений достаточно: submissions и model_runs оба null.
    expect(
      screen.getAllByText(ru['cp.statsNoData']).length,
    ).toBeGreaterThanOrEqual(2);
    // Пояснение для внешнего коллеги: модель не запускалась.
    expect(screen.getByText(ru['cp.statsExternalRuns'])).toBeInTheDocument();
  });

  it('renders an external colleague with the harness explanation and persona-only revision', async () => {
    const user = userEvent.setup();
    const addColleagueRevision = vi
      .fn()
      .mockResolvedValue(makeRevision({ id: 'rev3', revision_number: 3 }));
    renderColleague(
      panelClient({
        getColleague: vi.fn().mockResolvedValue(
          makeColleague({
            kind: 'external',
            participant_id: 'p-ai',
            revision: null,
          }),
        ),
        listColleagueRevisions: vi.fn().mockResolvedValue([]),
        addColleagueRevision,
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice @alice/ });
    // Тип виден в шапке.
    expect(within(drawer).getAllByText(ru['cp.kindExternal']).length).toBeGreaterThan(0);
    await openTab(user, ru['cp.tabConfig']);
    // Пояснение: модель не подключается, исполнение — внешний harness.
    expect(within(drawer).getAllByText(ru['cp.externalConfigNote']).length).toBeGreaterThan(0);
    // Смена типа админом доступна.
    expect(
      within(drawer).getByRole('button', { name: ru['cp.toInternal'] }),
    ).toBeInTheDocument();

    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.newRevision'] }),
    );
    await user.type(screen.getByLabelText(ru['cp.persona']), 'Persona only');
    // Форма без выбора модели: persona-only ревизия.
    expect(
      screen.queryByLabelText(ru['cp.revisionModel']),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ru['common.save'] }));

    await waitFor(() =>
      expect(addColleagueRevision).toHaveBeenCalledWith(
        'col1',
        expect.objectContaining({
          persona_text: 'Persona only',
          model_config_id: null,
        }),
      ),
    );
  });

  it('changes the kind: internal → external with confirmation, external → internal with a model', async () => {
    const user = userEvent.setup();
    const updateColleague = vi
      .fn()
      .mockResolvedValueOnce(makeColleague({ kind: 'external', participant_id: 'p-ai' }))
      .mockResolvedValue(makeColleague({ kind: 'internal' }));
    renderColleague(
      panelClient({
        // Вызовы: маршрут → панель → перечитка после смены типа.
        getColleague: vi
          .fn()
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValueOnce(makeColleague())
          .mockResolvedValue(makeColleague({ kind: 'external', participant_id: 'p-ai' })),
        updateColleague,
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice @alice/ });
    await openTab(user, ru['cp.tabConfig']);

    // internal → external: с подтверждением.
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.toExternal'] }),
    );
    const dialog = await screen.findByRole('dialog', { name: ru['cp.toExternalTitle'] });
    expect(dialog).toHaveTextContent(/harness/i);
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.toExternal'] }),
    );

    await waitFor(() =>
      expect(updateColleague).toHaveBeenCalledWith('col1', { kind: 'external' }),
    );
    expect(await screen.findByText(ru['cp.kindSaved'])).toBeInTheDocument();

    // external → internal: форма с выбором модельного конфига.
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.toInternal'] }),
    );
    await user.selectOptions(
      screen.getByLabelText(ru['cp.toInternalModel']),
      'cfg1',
    );
    await user.type(
      screen.getByLabelText(ru['cp.toInternalPersona']),
      'Back to internal persona',
    );
    await user.click(
      screen.getByRole('button', { name: ru['cp.toInternal'] }),
    );
    await waitFor(() =>
      expect(updateColleague).toHaveBeenCalledWith(
        'col1',
        expect.objectContaining({
          kind: 'internal',
          model_config_id: 'cfg1',
          persona_text: 'Back to internal persona',
        }),
      ),
    );
  });

  it('keeps the kind switch locked for the system secretary', async () => {
    const user = userEvent.setup();
    renderColleague(
      panelClient({
        getColleague: vi
          .fn()
          .mockResolvedValue(
            makeColleague({ role: 'system_secretary', handle: 'masha' }),
          ),
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice|masha/i });
    await openTab(user, ru['cp.tabConfig']);
    const button = screen.getByRole('button', { name: ru['cp.toExternal'] });
    expect(button).toBeDisabled();
    expect(screen.getByText(ru['cp.secretaryKindLocked'])).toBeInTheDocument();
  });

  it('shows an honest error with a way back when the colleague is not accessible', async () => {
    const user = userEvent.setup();
    renderColleague(
      panelClient({
        getColleague: vi.fn().mockRejectedValue(new Error('404')),
      }),
    );

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await user.click(
      await screen.findByRole('button', { name: ru['cp.backToTeam'] }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole('heading', { name: ru['tg.title'], level: 1 }),
    ).toBeInTheDocument();
  });
});


it('suggests a new address without saving or granting a role',async()=>{
  const user=userEvent.setup();
  renderColleague(panelClient());
  const name=await screen.findByLabelText('Имя');
  await user.clear(name);
  await user.type(name,'Маша');
  expect(screen.getByLabelText('Упоминание без @')).toHaveValue('masha');
  expect(screen.getByRole('switch',{name:'Секретарь'})).not.toBeChecked();
});
