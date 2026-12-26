import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../../api/client';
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
import type { Colleague, MeResponse } from '../../../api/types';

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

// Вызовы getColleague: маршрут → панель → перечитка после действия.
function colleagueSequence(before: Colleague, after: Colleague) {
  return vi
    .fn()
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(before)
    .mockResolvedValue(after);
}

function optionState(select: HTMLSelectElement) {
  return Array.from(select.options).map((option) => ({
    text: option.textContent,
    disabled: option.disabled,
  }));
}

async function openTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('tab', { name }));
}

async function loadedDrawer() {
  const drawer = await screen.findByTestId('entity-drawer');
  await within(drawer).findByRole('heading', { name: /Alice @alice/ });
  return drawer;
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
    expect(
      within(drawer).getAllByText(ru['colleagues.status.active']).length,
    ).toBeGreaterThan(0);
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

  it('hides lifecycle actions and editing from a non-admin', async () => {
    renderColleague(panelClient({ getMe: vi.fn().mockResolvedValue(testMe) }));

    const drawer = await loadedDrawer();
    expect(within(drawer).queryByTestId('cp-lifecycle')).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId('cp-edit')).not.toBeInTheDocument();
    expect(within(drawer).getByText(ru['cp.manageDenied'])).toBeInTheDocument();
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.lifecycle.disable'] }),
    ).not.toBeInTheDocument();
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

  it('shows every configured model in the revision form; unavailable ones are disabled with a reason', async () => {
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
    expect(optionState(select)).toEqual([
      { text: 'Qwen (qwen4-35b-a3b)', disabled: false },
      {
        text: `GLM 5.4 (glm-5.4) — ${ru['models.unavailable.model_disabled']}`,
        disabled: true,
      },
    ]);
    expect(select.value).toBe('cfg1');
  });

  it('does not hide models when the provider list fails to load', async () => {
    const user = userEvent.setup();
    renderColleague(
      panelClient({
        listModelProviders: vi.fn().mockRejectedValue(new Error('providers down')),
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabConfig']);
    await user.click(
      await screen.findByRole('button', { name: ru['cp.newRevision'] }),
    );
    const select = screen.getByLabelText(ru['cp.revisionModel']) as HTMLSelectElement;
    // Модели показаны заблокированными с причиной, а не спрятаны.
    expect(optionState(select)).toEqual([
      { text: ru['colleagues.modelNoneAvailable'], disabled: true },
      {
        text: `Qwen (qwen4-35b-a3b) — ${ru['models.unavailable.providers_unavailable']}`,
        disabled: true,
      },
    ]);
    expect(select.value).toBe('');
    // Пояснение видно у поля модели (та же ошибка показана и на фоне, в «Команде»).
    expect(
      await within(drawer).findAllByText(`${ru['models.providersLoadError']} providers down`),
    ).not.toHaveLength(0);
    expect(
      screen.getByRole('button', { name: ru['common.save'] }),
    ).toBeDisabled();
  });

  it('defaults the revision model to an available one only', async () => {
    const user = userEvent.setup();
    renderColleague(
      panelClient({
        // Модель текущей ревизии отключена: по умолчанию подставляется доступная.
        listModelConfigs: vi.fn().mockResolvedValue([
          makeConfig({ is_enabled: false }),
          makeConfig({ id: 'cfg2', model_id: 'glm-5.4', display_name: 'GLM 5.4' }),
        ]),
      }),
    );

    await screen.findByTestId('entity-drawer');
    await openTab(user, ru['cp.tabConfig']);
    await user.click(
      await screen.findByRole('button', { name: ru['cp.newRevision'] }),
    );
    expect(screen.getByLabelText(ru['cp.revisionModel'])).toHaveValue('cfg2');
  });

  it('disables an active colleague after an explicit confirmation as a reversible pause', async () => {
    const user = userEvent.setup();
    const disableColleague = vi
      .fn()
      .mockResolvedValue(makeColleague({ status: 'disabled' }));
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(
          makeColleague(),
          makeColleague({ status: 'disabled' }),
        ),
        disableColleague,
      }),
    );

    const drawer = await loadedDrawer();
    const lifecycle = within(drawer).getByTestId('cp-lifecycle');
    // Активному доступны «Отключить» и «Архивировать», но не «Включить».
    expect(
      within(lifecycle).queryByRole('button', { name: ru['cp.lifecycle.enable'] }),
    ).not.toBeInTheDocument();
    await user.click(
      within(lifecycle).getByRole('button', { name: ru['cp.lifecycle.disable'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.disableTitle'],
    });
    // Пауза обратима, история сохраняется.
    expect(dialog).toHaveTextContent(/истори/i);
    expect(dialog).toHaveTextContent(/обратим/i);
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.disable'] }),
    );

    await waitFor(() => expect(disableColleague).toHaveBeenCalledWith('col1'));
    expect(await within(drawer).findByTestId('cp-disabled-note')).toHaveTextContent(
      ru['cp.noteDisabled'],
    );
    // Отключение — не архив: архивный статус не подставляется.
    expect(
      within(drawer).queryByText(ru['colleagues.status.archived']),
    ).not.toBeInTheDocument();
    expect(
      await within(drawer).findByRole('button', { name: ru['cp.lifecycle.enable'] }),
    ).toBeInTheDocument();
  });

  it('enables a disabled colleague after confirmation', async () => {
    const user = userEvent.setup();
    const enableColleague = vi.fn().mockResolvedValue(makeColleague());
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(
          makeColleague({ status: 'disabled' }),
          makeColleague(),
        ),
        enableColleague,
      }),
    );

    const drawer = await loadedDrawer();
    // Отключённому коллеге открыто штатное редактирование.
    expect(within(drawer).getByTestId('cp-edit')).toBeInTheDocument();
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.lifecycle.enable'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.enableTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.enable'] }),
    );

    await waitFor(() => expect(enableColleague).toHaveBeenCalledWith('col1'));
    await waitFor(() =>
      expect(within(drawer).queryByTestId('cp-disabled-note')).not.toBeInTheDocument(),
    );
    expect(
      await within(drawer).findByRole('button', { name: ru['cp.lifecycle.disable'] }),
    ).toBeInTheDocument();
  });

  it('archives a colleague after a confirmation that names the consequences', async () => {
    const user = userEvent.setup();
    const archived = makeColleague({ status: 'archived', archived: true });
    const archiveColleague = vi.fn().mockResolvedValue(archived);
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(makeColleague(), archived),
        archiveColleague,
      }),
    );

    const drawer = await loadedDrawer();
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.lifecycle.archive'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.archiveTitle'],
    });
    expect(dialog).toHaveTextContent(/истори/i);
    expect(dialog).toHaveTextContent(/токен/i);
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.archive'] }),
    );

    await waitFor(() => expect(archiveColleague).toHaveBeenCalledWith('col1'));
    expect(await within(drawer).findByTestId('cp-archived-note')).toHaveTextContent(
      ru['cp.noteArchived'],
    );
    // Архивная карточка — только просмотр.
    await waitFor(() =>
      expect(within(drawer).queryByTestId('cp-edit')).not.toBeInTheDocument(),
    );
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.lifecycle.disable'] }),
    ).not.toBeInTheDocument();
    expect(
      await within(drawer).findByRole('button', { name: ru['cp.lifecycle.restore'] }),
    ).toBeInTheDocument();
  });

  it('restores an archived colleague and keeps its card read-only before that', async () => {
    const user = userEvent.setup();
    const archived = makeColleague({ status: 'archived', archived: true });
    const restoreColleague = vi.fn().mockResolvedValue(makeColleague());
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(archived, makeColleague()),
        restoreColleague,
      }),
    );

    const drawer = await loadedDrawer();
    expect(within(drawer).getByTestId('cp-archived-note')).toHaveTextContent(
      ru['cp.noteArchived'],
    );
    expect(within(drawer).queryByTestId('cp-edit')).not.toBeInTheDocument();
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.lifecycle.disable'] }),
    ).not.toBeInTheDocument();

    // Архивному недоступны новая ревизия и смена типа.
    await openTab(user, ru['cp.tabConfig']);
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.newRevision'] }),
    ).not.toBeInTheDocument();
    expect(within(drawer).getByTestId('cp-revision-inactive')).toHaveTextContent(
      ru['cp.newRevisionInactive'],
    );
    expect(
      within(drawer).queryByRole('button', { name: ru['cp.toExternal'] }),
    ).not.toBeInTheDocument();

    await openTab(user, ru['cp.tabProfile']);
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.lifecycle.restore'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.restoreTitle'],
    });
    expect(dialog).toHaveTextContent(/восстанавлива/i);
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.restore'] }),
    );

    await waitFor(() => expect(restoreColleague).toHaveBeenCalledWith('col1'));
    await waitFor(() =>
      expect(within(drawer).queryByTestId('cp-archived-note')).not.toBeInTheDocument(),
    );
    expect(within(drawer).getByTestId('cp-edit')).toBeInTheDocument();
  });

  it('shows a lifecycle conflict as readable text and keeps the raw reason code', async () => {
    const user = userEvent.setup();
    const archiveColleague = vi
      .fn()
      .mockRejectedValue(
        new ApiError(409, 'transfer_lead_first', 'colleague leads project p1'),
      );
    renderColleague(panelClient({ archiveColleague }));

    const drawer = await loadedDrawer();
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.lifecycle.archive'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.archiveTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.archive'] }),
    );

    const error = await within(drawer).findByTestId('cp-lifecycle-error');
    expect(error).toHaveTextContent(ru['error.transfer_lead_first']);
    expect(error).toHaveTextContent('transfer_lead_first');
    // Диалог закрыт, чтобы текст ошибки был виден.
    expect(
      screen.queryByRole('dialog', { name: ru['cp.lifecycle.archiveTitle'] }),
    ).not.toBeInTheDocument();
    expect(archiveColleague).toHaveBeenCalledTimes(1);
  });

  it('explains that the secretary role must be transferred before disabling', async () => {
    const user = userEvent.setup();
    const secretary = makeColleague({ role: 'system_secretary', handle: 'masha' });
    const disableColleague = vi.fn().mockRejectedValue(
      new ApiError(409, 'transfer_secretary_first', 'secretary'),
    );
    renderColleague(
      panelClient({
        getColleague: vi.fn().mockResolvedValue(secretary),
        disableColleague,
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice @masha/i });
    await user.click(
      within(drawer).getByRole('button', { name: ru['cp.lifecycle.disable'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['cp.lifecycle.disableTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['cp.lifecycle.disable'] }),
    );

    const error = await within(drawer).findByTestId('cp-lifecycle-error');
    expect(error).toHaveTextContent(ru['error.transfer_secretary_first']);
    expect(error).toHaveTextContent('transfer_secretary_first');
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
          .mockResolvedValue(makeColleague({ kind: 'external', participant_id: 'p-ai' })),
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
        getColleague: colleagueSequence(
          makeColleague(),
          makeColleague({ kind: 'external', participant_id: 'p-ai' }),
        ),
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

describe('colleague editing', () => {
  it('suggests a new address without saving or granting a role', async () => {
    const user = userEvent.setup();
    const client = panelClient();
    renderColleague(client);
    const drawer = await loadedDrawer();
    const edit = within(drawer).getByTestId('cp-edit');
    const name = within(edit).getByLabelText(ru['colleagues.name']);
    await user.clear(name);
    await user.type(name, 'Маша');
    expect(within(edit).getByLabelText(ru['colleagues.handle'])).toHaveValue('masha');
    expect(screen.getByRole('switch', { name: 'Секретарь' })).not.toBeChecked();
    // Ничего не сохраняется, пока админ не подтвердит.
    expect(client.updateColleague).not.toHaveBeenCalled();
  });

  it('edits name, handle and role through PATCH with only the changed fields', async () => {
    const user = userEvent.setup();
    const updated = makeColleague({ name: 'Вера', handle: 'vera-2', role: 'reviewer' });
    const updateColleague = vi.fn().mockResolvedValue(updated);
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(makeColleague(), updated),
        updateColleague,
      }),
    );

    const drawer = await loadedDrawer();
    const edit = within(drawer).getByTestId('cp-edit');
    // Без изменений сохранять нечего.
    expect(within(edit).getByRole('button', { name: ru['common.save'] })).toBeDisabled();

    await user.clear(within(edit).getByLabelText(ru['colleagues.name']));
    await user.type(within(edit).getByLabelText(ru['colleagues.name']), 'Вера');
    const handle = within(edit).getByLabelText(ru['colleagues.handle']);
    await user.clear(handle);
    await user.type(handle, 'vera-2');
    await user.selectOptions(within(edit).getByLabelText(ru['colleagues.role']), 'reviewer');
    await user.click(within(edit).getByRole('button', { name: ru['common.save'] }));

    await waitFor(() =>
      expect(updateColleague).toHaveBeenCalledWith('col1', {
        name: 'Вера',
        handle: 'vera-2',
        role: 'reviewer',
      }),
    );
    expect(await within(drawer).findByText(ru['cp.editSaved'])).toBeInTheDocument();
  });

  it('shows an early handle conflict at the field and applies the suggestion', async () => {
    const user = userEvent.setup();
    const checkColleagueHandle = vi.fn((handle: string) =>
      Promise.resolve(
        handle === 'vera'
          ? { handle, available: false, reason_code: 'handle_taken' as const, suggestion: 'vera-2' }
          : { handle, available: true, reason_code: null, suggestion: null },
      ),
    );
    const updateColleague = vi.fn().mockResolvedValue(
      makeColleague({ name: 'Вера', handle: 'vera-2' }),
    );
    renderColleague(
      panelClient({
        checkColleagueHandle,
        updateColleague,
        getColleague: colleagueSequence(
          makeColleague(),
          makeColleague({ name: 'Вера', handle: 'vera-2' }),
        ),
      }),
    );

    const drawer = await loadedDrawer();
    const edit = within(drawer).getByTestId('cp-edit');
    const name = within(edit).getByLabelText(ru['colleagues.name']);
    await user.clear(name);
    await user.type(name, 'Вера');

    const conflict = await within(edit).findByTestId('handle-conflict');
    expect(conflict).toHaveTextContent(ru['error.handle_taken']);
    expect(conflict).toHaveTextContent('vera-2');
    await user.click(
      within(conflict).getByRole('button', { name: ru['colleagues.handleApply'] }),
    );
    expect(within(edit).getByLabelText(ru['colleagues.handle'])).toHaveValue('vera-2');
    expect(await within(edit).findByTestId('handle-note')).toHaveTextContent(
      ru['colleagues.handleAvailable'],
    );

    await user.click(within(edit).getByRole('button', { name: ru['common.save'] }));
    await waitFor(() =>
      expect(updateColleague).toHaveBeenCalledWith(
        'col1',
        expect.objectContaining({ name: 'Вера', handle: 'vera-2' }),
      ),
    );
  });

  it('shows a server-side handle conflict at the field, not as a common banner', async () => {
    const user = userEvent.setup();
    const updateColleague = vi.fn().mockRejectedValue(
      new ApiError(409, 'handle_reserved', 'reserved'),
    );
    renderColleague(panelClient({ updateColleague }));

    const drawer = await loadedDrawer();
    const edit = within(drawer).getByTestId('cp-edit');
    const handle = within(edit).getByLabelText(ru['colleagues.handle']);
    await user.clear(handle);
    await user.type(handle, 'dasha');
    await user.click(within(edit).getByRole('button', { name: ru['common.save'] }));

    const fieldError = await within(edit).findByTestId('handle-server-error');
    expect(fieldError).toHaveTextContent(ru['error.handle_reserved']);
    // Форма остаётся открытой; общего баннера нет.
    expect(within(edit).getAllByRole('alert')).toHaveLength(1);
    expect(within(edit).getByLabelText(ru['colleagues.handle'])).toHaveValue('dasha');
  });

  it('shows and clears external model and harness of an external colleague', async () => {
    const user = userEvent.setup();
    const external = makeColleague({
      kind: 'external',
      participant_id: 'p-ai',
      external_model: 'gpt-5',
      external_harness: 'codex-cli',
    });
    const cleared = makeColleague({ kind: 'external', participant_id: 'p-ai' });
    const updateColleague = vi.fn().mockResolvedValue(cleared);
    renderColleague(
      panelClient({
        getColleague: colleagueSequence(external, cleared),
        updateColleague,
      }),
    );

    const drawer = await loadedDrawer();
    // Справочные поля видны в профиле.
    expect(within(drawer).getByTestId('cp-external-model')).toHaveTextContent('gpt-5');
    expect(within(drawer).getByTestId('cp-external-harness')).toHaveTextContent('codex-cli');

    const edit = within(drawer).getByTestId('cp-edit');
    expect(within(edit).getByText(ru['colleagues.externalFieldsHint'])).toBeInTheDocument();
    await user.clear(within(edit).getByLabelText(ru['colleagues.externalModel']));
    await user.clear(within(edit).getByLabelText(ru['colleagues.externalHarness']));
    await user.click(within(edit).getByRole('button', { name: ru['common.save'] }));

    // Явный null очищает поля; прочие поля не передаются.
    await waitFor(() =>
      expect(updateColleague).toHaveBeenCalledWith('col1', {
        external_model: null,
        external_harness: null,
      }),
    );
  });

  it('keeps the system secretary role locked in the edit form', async () => {
    renderColleague(
      panelClient({
        getColleague: vi
          .fn()
          .mockResolvedValue(makeColleague({ role: 'system_secretary', handle: 'masha' })),
      }),
    );

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: /Alice @masha/ });
    const role = within(drawer).getByLabelText(ru['colleagues.role']) as HTMLSelectElement;
    expect(role).toBeDisabled();
    expect(role.value).toBe('system_secretary');
    expect(within(drawer).getByText(ru['cp.roleLocked'])).toBeInTheDocument();
  });
});
