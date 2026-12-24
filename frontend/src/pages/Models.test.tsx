import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
} from '../test-utils';

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

function adminClient(overrides: Record<string, unknown> = {}) {
  return makeApi({
    getMe: vi.fn().mockResolvedValue({
      ...testMe,
      memberships: [
        { scope_kind: 'instance', scope_id: null, role: 'admin' },
      ],
    }),
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    listModelProviders: vi.fn().mockResolvedValue([]),
    listModelConfigs: vi.fn().mockResolvedValue([]),
    ...overrides,
  });
}

async function openModelsTab(user: ReturnType<typeof userEvent.setup>) {
  const tab = await screen.findByTestId('pm-tab-models');
  await user.click(tab);
  await waitFor(() =>
    expect(tab).toHaveAttribute('aria-selected', 'true'),
  );
}

/** Opens the provider drawer and switches to the «Модели (N)» tab. */
async function openProviderModelsTab(
  user: ReturnType<typeof userEvent.setup>,
  providerId = 'prov1',
) {
  await user.click(await screen.findByTestId(`provider-row-${providerId}`));
  await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
  await user.click(screen.getByTestId('pm-provider-tab-models'));
}

describe('settings: providers and models', () => {
  it(
    'creates a provider from the editor, sends the raw key and reloads the list',
    async () => {
      const api = adminClient({
        listModelProviders: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValue([makeProvider()]),
      });
      const user = userEvent.setup();
      renderAt('/settings?section=models', api);

      expect(
        await screen.findByText(ru['models.emptyProviders']),
      ).toBeInTheDocument();

      await user.click(
        screen.getByRole('button', { name: ru['models.addProvider'] }),
      );
      await screen.findByRole('dialog', { name: ru['models.newProvider'] });
      // Openai-compatible supports two methods: choose the API key.
      await user.selectOptions(screen.getByLabelText(ru['models.authLabel']), 'api_key');
      const keyInput = screen.getByLabelText(ru['models.apiKey']);
      expect(keyInput).toHaveAttribute('type', 'password');
      // Without a saved key the field says to paste the key.
      expect(keyInput).toHaveAttribute('placeholder', ru['models.apiKeyInsert']);
      await user.type(keyInput, 'super-secret-key');
      await user.type(
        screen.getByLabelText(ru['models.providerName']),
        'LAN provider',
      );
      await user.type(
        screen.getByLabelText(ru['models.baseUrl']),
        'http://127.0.0.1:9999/v1',
      );
      await user.click(
        screen.getByRole('button', { name: ru['gateway.save'] }),
      );

      await waitFor(() =>
        expect(api.createModelProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'LAN provider',
            base_url: 'http://127.0.0.1:9999/v1',
            api_key: 'super-secret-key',
          }),
        ),
      );
      expect(await screen.findByTestId('provider-row-prov1')).toBeInTheDocument();
      // The raw key is never rendered anywhere.
      expect(screen.queryByText('super-secret-key')).not.toBeInTheDocument();
      // The editor is closed after saving.
      expect(
        screen.queryByRole('dialog', { name: ru['models.newProvider'] }),
      ).not.toBeInTheDocument();
    },
    15000,
  );

  it('shows the new labels and keeps the timeout in the main form', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ auth_methods: ['none', 'api_key'] }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    // «Тип API» открывается и показывает единственную поддерживаемую опцию.
    const kindSelect = screen.getByLabelText(ru['models.kindLabel']);
    expect(kindSelect).not.toBeDisabled();
    expect(
      within(kindSelect).getByText(ru['models.kindOpenai']),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(ru['models.baseUrl'])).toBeInTheDocument();
    expect(screen.getByLabelText(ru['models.timeout'])).toBeInTheDocument();
    // Таймаут — в основной форме, без блока расширенных параметров.
    expect(screen.queryByText('Расширенные параметры')).not.toBeInTheDocument();
    // «Модель для проверки» и «Найти модели» убраны.
    expect(screen.queryByText('Модель для проверки')).not.toBeInTheDocument();
    expect(screen.queryByText('Найти модели')).not.toBeInTheDocument();
  });

  it('runs the connection test from the editor and reports the result in a toast', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      testModelProvider: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          method: 'models_list',
          latency_ms: 12,
          error_code: null,
          models_discovered: 3,
        })
        .mockResolvedValueOnce({ ok: true, method: 'models_list', latency_ms: 34, error_code: null })
        .mockRejectedValueOnce(new ApiError(502, 'provider_unavailable', 'boom')),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    await user.click(screen.getByTestId('pm-provider-test'));
    expect(
      await screen.findByText(`${ru['models.testPassed']} · 12 мс`),
    ).toBeInTheDocument();
    // «Найдено N …» идёт второй строкой отдельным элементом меньшего шрифта.
    expect(
      await screen.findByText('Найдено 3 модели'),
    ).toHaveClass('toast-detail');
    // Saved provider: the check takes no model and no form values.
    expect(api.testModelProvider).toHaveBeenCalledWith('prov1');
    expect(api.testModelProviderDraft).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('pm-provider-test'));
    const secondLine = await screen.findByText(
      `${ru['models.testPassed']} · 34 мс`,
    );
    // Без models_discovered второй строки нет.
    const secondToast = secondLine.closest('.toast');
    expect(secondToast).not.toBeNull();
    expect(
      within(secondToast as HTMLElement).queryByText(/Найдено/),
    ).not.toBeInTheDocument();

    await user.click(screen.getByTestId('pm-provider-test'));
    expect(
      await screen.findByText('provider_unavailable: boom'),
    ).toBeInTheDocument();
    // The result is no longer rendered inside the drawer.
    expect(
      screen.queryByTestId('pm-provider-test-result'),
    ).not.toBeInTheDocument();
  });

  it('explains free_check_unavailable instead of a failed connection', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      testModelProvider: vi.fn().mockResolvedValue({
        ok: false,
        method: 'models_list',
        latency_ms: 20,
        error_code: 'free_check_unavailable',
        error_detail: null,
        models_discovered: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(screen.getByTestId('pm-provider-test'));
    expect(
      await screen.findByText(ru['models.freeCheckUnavailable']),
    ).toHaveClass('toast-detail');
    expect(api.testModelProvider).toHaveBeenCalledWith('prov1');
  });

  it('shows the provider error detail and a journal link in the failure toast', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      testModelProvider: vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          latency_ms: 45,
          error_code: 'auth_failed',
          error_detail: 'bad key',
        })
        .mockResolvedValueOnce({ ok: false, latency_ms: 30, error_code: 'access_denied' })
        .mockResolvedValueOnce({ ok: true, latency_ms: 20, error_code: null }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    await user.click(screen.getByTestId('pm-provider-test'));
    const firstLine = await screen.findByText(
      `${ru['models.testFail']} · auth_failed`,
    );
    expect(firstLine).toBeInTheDocument();
    // A known failure code shows the friendly text, not the raw detail.
    const detail = await screen.findByText(ru['models.testAuthFailed']);
    expect(detail).toHaveClass('toast-detail');
    const failureToast = detail.closest('.toast');
    expect(failureToast).not.toBeNull();
    const link = within(failureToast as HTMLElement).getByRole('link', {
      name: ru['models.testErrorJournal'],
    });
    expect(link).toHaveAttribute('href', '/settings?section=audit');

    await user.click(screen.getByTestId('pm-provider-test'));
    const secondLine = await screen.findByText(
      `${ru['models.testFail']} · access_denied`,
    );
    const secondToast = secondLine.closest('.toast');
    expect(secondToast).not.toBeNull();
    expect(
      within(secondToast as HTMLElement).getByText(ru['models.testAccessDenied']),
    ).toBeInTheDocument();
    expect(
      within(secondToast as HTMLElement).getByRole('link', {
        name: ru['models.testErrorJournal'],
      }),
    ).toHaveAttribute('href', '/settings?section=audit');

    // The success toast contains no journal link.
    await user.click(screen.getByTestId('pm-provider-test'));
    const successLine = await screen.findByText(
      `${ru['models.testPassed']} · 20 мс`,
    );
    const successToast = successLine.closest('.toast');
    expect(successToast).not.toBeNull();
    expect(
      within(successToast as HTMLElement).queryByRole('link'),
    ).not.toBeInTheDocument();
  });

  it(
    'lists all provider models by default in the «Модели» tab and filters by «Только активные»',
    async () => {
      const api = adminClient({
        listModelProviders: vi.fn().mockResolvedValue([
          makeProvider({ models_total: 11, models_enabled: 1 }),
        ]),
        listModelConfigs: vi.fn().mockResolvedValue([
          makeConfig(),
          ...Array.from({length: 9}, (_, i) => makeConfig({ id: 'more'+i, is_enabled: false })),
          makeConfig({ id: 'cfg2', model_id: 'glm-4', display_name: 'GLM', is_enabled: false }),
        ]),
      });
      const user = userEvent.setup();
      renderAt('/settings?section=models', api);

      await openProviderModelsTab(user);
      expect(screen.getByTestId('pm-provider-tab-models')).toHaveTextContent('Модели (11)');
      // Both models are visible by default.
      expect(await screen.findByTestId('provider-catalog-row-cfg1')).toBeInTheDocument();
      expect(screen.getByTestId('provider-catalog-row-cfg2')).toBeInTheDocument();
      // «Только активные» hides the disabled one.
      await user.click(screen.getByTestId('pm-only-active'));
      expect(screen.queryByTestId('provider-catalog-row-cfg2')).not.toBeInTheDocument();
      expect(screen.getByTestId('provider-catalog-row-cfg1')).toBeInTheDocument();
      // Search by «Найти модель…» narrows the list.
      await user.click(screen.getByTestId('pm-only-active'));
      await user.type(screen.getByPlaceholderText(ru['models.searchModelAction']), 'GLM');
      expect(screen.queryByTestId('provider-catalog-row-cfg1')).not.toBeInTheDocument();
      expect(screen.getByTestId('provider-catalog-row-cfg2')).toBeInTheDocument();
    },
    15000,
  );

  it('opens the model editor with the provider preselected from the «Модели» tab', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openProviderModelsTab(user);
    await user.click(screen.getByTestId('pm-add-model-from-provider'));
    await screen.findByRole('dialog', { name: ru['models.newConfig'] });
    expect(screen.queryByLabelText(ru['models.provider'])).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent(makeProvider().name);
    await user.keyboard('{Escape}');
    expect(await screen.findByTestId('pm-provider-tab-models')).toHaveAttribute('aria-selected', 'true');
  });

  it('refreshes the catalog from the provider tab and lists new models disabled', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([
          makeConfig({
            id: 'cfg-new',
            model_id: 'glm-5.3-flash',
            display_name: 'glm-5.3-flash',
            is_enabled: false,
            is_default: false,
          }),
        ]),
      refreshProviderModels: vi
        .fn()
        .mockResolvedValue({
          ok: true,
          latency_ms: 35,
          error_code: null,
          models_discovered: 13,
          created: 13,
        }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openProviderModelsTab(user);
    await user.click(screen.getByTestId('pm-refresh-models'));
    expect(api.refreshProviderModels).toHaveBeenCalledWith('prov1');
    // «Обновить список моделей» больше не подменяет проверку подключения.
    expect(api.testModelProviderDraft).not.toHaveBeenCalled();
    expect(api.testModelProvider).not.toHaveBeenCalled();

    expect(
      await screen.findByText(ru['models.refreshDone']),
    ).toBeInTheDocument();
    expect(
      screen.getByText(ru['models.refreshAddedMany'].replace('{count}', '13')),
    ).toHaveClass('toast-detail');
    // The discovered model appears in the provider catalog and stays off.
    expect(await screen.findByText('glm-5.3-flash')).toBeInTheDocument();
    expect(screen.getByTestId('config-toggle-cfg-new')).not.toBeChecked();
  });

  it('reports an up-to-date catalog when refresh adds nothing', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      refreshProviderModels: vi
        .fn()
        .mockResolvedValue({
          ok: true,
          latency_ms: 21,
          error_code: null,
          models_discovered: 2,
          created: 0,
        }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openProviderModelsTab(user);
    await user.click(screen.getByTestId('pm-refresh-models'));
    expect(
      await screen.findByText(ru['models.refreshUpToDate']),
    ).toHaveClass('toast-detail');
    expect(screen.queryByText(/Добавлен/)).not.toBeInTheDocument();
  });

  it('shows the refresh failure toast with detail and a journal link', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      refreshProviderModels: vi.fn().mockResolvedValue({
        ok: false,
        latency_ms: 40,
        error_code: 'http_429',
        error_detail: 'Rate limit exceeded',
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openProviderModelsTab(user);
    await user.click(screen.getByTestId('pm-refresh-models'));
    const line = await screen.findByText(
      `${ru['models.refreshFail']} · http_429`,
    );
    const detail = await screen.findByText('Rate limit exceeded');
    expect(detail).toHaveClass('toast-detail');
    const toast = line.closest('.toast');
    expect(toast).not.toBeNull();
    const link = within(toast as HTMLElement).getByRole('link', {
      name: ru['models.testErrorJournal'],
    });
    expect(link).toHaveAttribute('href', '/settings?section=audit');
    expect(api.refreshProviderModels).toHaveBeenCalledWith('prov1');
  });

  it('refreshes only the saved provider without sending, saving or losing the draft', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      refreshProviderModels: vi.fn().mockResolvedValue({ ok: true, created: 0, models_discovered: 4 }),
      patchModelProvider: vi.fn(),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    const urlInput = screen.getByLabelText(ru['models.baseUrl']);
    await user.clear(urlInput);
    await user.type(urlInput, 'http://127.0.0.1:8787/v1');
    await user.click(screen.getByTestId('pm-provider-tab-models'));
    await user.click(screen.getByTestId('pm-refresh-models'));

    expect(api.refreshProviderModels).toHaveBeenCalledExactlyOnceWith('prov1');
    expect(api.patchModelProvider).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('pm-provider-tab-settings'));
    expect(screen.getByLabelText(ru['models.baseUrl'])).toHaveValue('http://127.0.0.1:8787/v1');
  });

  it('tests a new provider connection from the draft without saving it', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([]),
      testModelProviderDraft: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          method: 'models_list',
          latency_ms: 21,
          error_code: null,
          models_discovered: 5,
        }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(
      await screen.findByText(ru['models.emptyProviders']),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: ru['models.addProvider'] }),
    );
    await screen.findByRole('dialog', { name: ru['models.newProvider'] });

    await user.type(
      screen.getByLabelText(ru['models.providerName']),
      'Draft provider',
    );
    await user.type(
      screen.getByLabelText(ru['models.baseUrl']),
      'http://127.0.0.1:9999/v1',
    );
    await user.selectOptions(screen.getByLabelText(ru['models.authLabel']), 'api_key');
    await user.type(screen.getByLabelText(ru['models.apiKey']), 'draft-key-9');

    const testButton = screen.getByTestId('pm-provider-test');
    expect(testButton).toBeEnabled();
    await user.click(testButton);

    expect(
      await screen.findByText(`${ru['models.testPassed']} · 21 мс`),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(ru['models.modelsFoundMany'].replace('{count}', '5')),
    ).toHaveClass('toast-detail');
    expect(api.testModelProviderDraft).toHaveBeenCalledWith({
      base_url: 'http://127.0.0.1:9999/v1',
      api_key: 'draft-key-9',
      timeout_seconds: 30,
    });
    // The draft test never creates the provider by itself.
    expect(api.createModelProvider).not.toHaveBeenCalled();
    expect(
      screen.getByRole('dialog', { name: ru['models.newProvider'] }),
    ).toBeInTheDocument();
  });

  it('keeps the draft test button disabled while base_url is empty or invalid', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(
      await screen.findByText(ru['models.emptyProviders']),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: ru['models.addProvider'] }),
    );
    await screen.findByRole('dialog', { name: ru['models.newProvider'] });

    expect(screen.getByTestId('pm-provider-test')).toBeDisabled();

    await user.type(screen.getByLabelText(ru['models.baseUrl']), 'not-a-url');
    expect(screen.getByTestId('pm-provider-test')).toBeDisabled();
  });

  it('disables the test button for a saved disabled provider', async () => {
    const api = adminClient({
      listModelProviders: vi
        .fn()
        .mockResolvedValue([makeProvider({ is_enabled: false })]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    expect(screen.getByTestId('pm-provider-test')).toBeDisabled();
  });

  it('expands the settings drawer from the shared header button like other panels', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    const expand = screen.getByTestId('pm-drawer-expand');
    expect(expand).toHaveAttribute('aria-label', ru['shell.expandPanel']);
    const drawer = expand.closest('.pm-drawer');
    expect(drawer).not.toBeNull();
    expect(drawer).not.toHaveClass('expanded');

    await user.click(expand);
    expect(expand).toHaveAttribute('aria-label', ru['shell.collapsePanel']);
    expect(drawer).toHaveClass('expanded');

    await user.click(expand);
    expect(expand).toHaveAttribute('aria-label', ru['shell.expandPanel']);
    expect(drawer).not.toHaveClass('expanded');
  });

  it('toggles the provider master switch and deletes via confirmation', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    await user.click(screen.getByLabelText(ru['models.masterConnectionAria']));
    await waitFor(() =>
      expect(api.patchModelProvider).toHaveBeenCalledWith('prov1', {
        is_enabled: false,
      }),
    );

    await user.click(screen.getByTestId('pm-provider-delete'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['models.deleteProviderTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.confirmDelete'] }),
    );
    await waitFor(() =>
      expect(api.deleteModelProvider).toHaveBeenCalledWith('prov1'),
    );
  });

  it('shows a single auth method as text, not a disabled select', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ kind: 'anthropic_messages', auth_methods: ['api_key'], has_api_key: true }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    expect(screen.getByTestId('pm-auth-single')).toHaveTextContent(ru['models.authApiKey']);
    expect(screen.queryByLabelText(ru['models.authLabel'])).not.toBeInTheDocument();
  });

  it(
    'edits an existing provider with only changed fields and keeps the saved key',
    async () => {
      const api = adminClient({
        listModelProviders: vi.fn().mockResolvedValue([
          makeProvider({ has_api_key: true, masked_api_key: 'sk-***last' }),
        ]),
      });
      const user = userEvent.setup();
      renderAt('/settings?section=models', api);

      await user.click(await screen.findByTestId('provider-row-prov1'));
      await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
      // The masked key is shown honestly; the raw key is unknown to the client.
      expect(screen.getByText('Ключ сохранён: sk-***last')).toBeInTheDocument();
      // With a saved key the field asks to leave it empty to keep it.
      const keyInput = screen.getByLabelText(ru['models.apiKey']);
      expect(keyInput).toHaveAttribute('placeholder', ru['models.apiKeyKeep']);
      // The key deletion checkbox is gone.
      expect(screen.queryByText('Удалить сохранённый ключ')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Удалить сохранённый ключ')).not.toBeInTheDocument();

      const nameInput = screen.getByLabelText(ru['models.providerName']);
      await user.clear(nameInput);
      await user.type(nameInput, 'Renamed');
      await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));

      await waitFor(() =>
        expect(api.patchModelProvider).toHaveBeenCalledWith('prov1', {
          name: 'Renamed',
        }),
      );
      // No other PATCH happened (empty key field is not sent).
      expect(api.patchModelProvider).toHaveBeenCalledTimes(1);
      expect(api.patchModelProvider).not.toHaveBeenCalledWith(
        'prov1',
        expect.objectContaining({ api_key: expect.anything() }),
      );
    },
    15000,
  );

  it('asks to enter the key again when base_url changes without a new key', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ has_api_key: true, masked_api_key: 'sk-***last' }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    const urlInput = screen.getByLabelText(ru['models.baseUrl']);
    await user.clear(urlInput);
    await user.type(urlInput, 'http://127.0.0.1:8787/v1');
    // An inline hint appears as soon as the address changed.
    expect(screen.getByTestId('pm-reenter-key')).toHaveTextContent(ru['models.reenterKey']);
    // The test never sends the old key to a new recipient.
    await user.click(screen.getByTestId('pm-provider-test'));
    expect(api.testModelProviderDraft).not.toHaveBeenCalled();
    expect(api.testModelProvider).not.toHaveBeenCalled();
  });

  it('shows the reenter_api_key error from the server as a readable message', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ has_api_key: true, masked_api_key: 'sk-***last' }),
      ]),
      patchModelProvider: vi
        .fn()
        .mockRejectedValue(new ApiError(422, 'reenter_api_key', 'reenter')),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    const urlInput = screen.getByLabelText(ru['models.baseUrl']);
    await user.clear(urlInput);
    await user.type(urlInput, 'http://127.0.0.1:8787/v1');
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() => expect(api.patchModelProvider).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(ru['models.reenterKey'], { selector: '.pm-drawer-error' }),
    ).toBeInTheDocument();
    // The empty key is never sent from the browser.
    expect(api.patchModelProvider).toHaveBeenCalledWith('prov1', {
      base_url: 'http://127.0.0.1:8787/v1',
    });
  });

  it(
    'creates a model with a preselected provider and reports missing capabilities honestly',
    async () => {
      const api = adminClient({
        listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
        listModelConfigs: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValue([makeConfig({ capabilities: {} })]),
      });
      const user = userEvent.setup();
      renderAt('/settings?section=models', api);

      await screen.findByTestId('pm-provider-list');
      await user.click(screen.getByTestId('pm-tab-models'));
      expect(
        await screen.findByText(ru['models.emptyConfigs']),
      ).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: ru['models.addModel'] }));
      await screen.findByRole('dialog', { name: ru['models.newConfig'] });
      // The provider is preselected: the first enabled one.
      expect(screen.getByLabelText(ru['models.provider'])).toHaveValue('prov1');
      await user.type(
        screen.getByLabelText(ru['models.displayName']),
        'Qwen2',
      );
      await user.type(screen.getByLabelText(ru['models.modelId']), 'qwen-new');
      await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));

      await waitFor(() =>
        expect(api.createModelConfig).toHaveBeenCalledWith(
          expect.objectContaining({
            provider_id: 'prov1',
            model_id: 'qwen-new',
          }),
        ),
      );
      expect(await screen.findByTestId('model-row-cfg1')).toBeInTheDocument();

      // A model without declared capabilities shows «Нет данных», not false.
      await user.click(screen.getByRole('button', { name: 'Qwen' }));
      await screen.findByRole('dialog', { name: 'Qwen' });
      await user.click(screen.getByTestId('pm-model-tab-caps'));
      expect(
        await screen.findByTestId('cap-text-status'),
      ).toHaveTextContent(ru['models.cap.unknown']);
      expect(screen.getByTestId('cap-images-status')).toHaveTextContent(
        ru['models.cap.unknown'],
      );
      expect(screen.getByText(ru['models.capsNote'])).toBeInTheDocument();
    },
    15000,
  );

  it('toggles a model from the row and explains model_config_in_use instead of fake success', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      deleteModelConfig: vi
        .fn()
        .mockRejectedValue(new ApiError(409, 'model_config_in_use', 'in use')),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    await user.click(
      await screen.findByLabelText(
        ru['models.activityOf'].replace('{name}', 'Qwen'),
      ),
    );
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        is_enabled: false,
      }),
    );

    await user.click(screen.getByRole('button', { name: 'Qwen' }));
    await screen.findByRole('dialog', { name: 'Qwen' });
    await user.click(screen.getByTestId('pm-model-delete'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['models.deleteConfigTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.confirmDelete'] }),
    );
    expect(
      await screen.findByText(ru['error.model_config_in_use']),
    ).toBeInTheDocument();
    // The stale list entry is still there: the deletion was rejected.
    expect(screen.getByTestId('model-row-cfg1')).toBeInTheDocument();
  });

  it('switches tabs with honest counters and marks a model behind a disabled provider', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ models_total: 1, models_enabled: 1 }),
        makeProvider({ id: 'prov2', name: 'Cloud', is_enabled: false, models_total: 1, models_enabled: 1 }),
      ]),
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig(),
        makeConfig({ id: 'cfg2', provider_id: 'prov2' }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    const providersTab = await screen.findByTestId('pm-tab-providers');
    expect(providersTab).toHaveTextContent('2');
    expect(screen.getByTestId('pm-tab-models')).toHaveTextContent('1');
    expect(providersTab).toHaveAttribute('aria-selected', 'true');
    // «N из M» in the connected models column.
    expect(screen.getByTestId('provider-count-prov1')).toHaveTextContent('1 из 1');

    await user.click(screen.getByTestId('pm-tab-models'));
    expect(await screen.findByTestId('model-row-cfg1')).toBeInTheDocument();
    expect(screen.getByTestId('pm-tab-models')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // With ≤10 configs the search/filter toolbar is hidden.
    expect(screen.queryByLabelText(ru['models.search'])).not.toBeInTheDocument();
    expect(screen.queryByTestId('model-row-cfg2')).not.toBeInTheDocument();
    expect(screen.getByTestId('config-toggle-cfg1')).toBeChecked();
    expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(ru['models.availNotChecked']);
    expect(screen.getByTestId('config-test-cfg1')).toBeEnabled();
  });

  it('shows «N из M» counts including zero for providers with no models', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider(),
        makeProvider({ id: 'prov2', name: 'Empty', models_total: 0, models_enabled: 0 }),
        makeProvider({ id: 'prov3', name: 'Partial', models_total: 5, models_enabled: 0 }),
      ]),
    });
    renderAt('/settings?section=models', api);

    expect(await screen.findByTestId('provider-count-prov1')).toHaveTextContent('0 из 0');
    expect(screen.getByTestId('provider-count-prov2')).toHaveTextContent('0 из 0');
    expect(screen.getByTestId('provider-count-prov3')).toHaveTextContent('0 из 5');
    // No technical footer hint remains.
    expect(screen.queryByText(/Автообнаружение моделей/)).not.toBeInTheDocument();
  });

  it('hides provider search at ≤10 providers and shows it from 11', async () => {
    const ten = Array.from({ length: 10 }, (_, i) =>
      makeProvider({ id: `p${i}`, name: `Provider ${i}` }),
    );
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue(ten),
    });
    const { unmount } = renderAt('/settings?section=models', api);
    expect(await screen.findByTestId('provider-row-p0')).toBeInTheDocument();
    expect(screen.queryByLabelText(ru['models.search'])).not.toBeInTheDocument();
    expect(screen.queryByLabelText(ru['models.filterStatus'])).not.toBeInTheDocument();
    unmount();

    const eleven = [
      ...ten,
      makeProvider({ id: 'p10', name: 'Provider 10' }),
    ];
    const api2 = adminClient({
      listModelProviders: vi.fn().mockResolvedValue(eleven),
    });
    renderAt('/settings?section=models', api2);
    expect(await screen.findByTestId('provider-row-p10')).toBeInTheDocument();
    expect(screen.getByLabelText(ru['models.search'])).toBeInTheDocument();
    expect(screen.getByLabelText(ru['models.filterStatus'])).toBeInTheDocument();
  });

  it('filters providers by search text and status when more than ten exist', async () => {
    const providers = Array.from({ length: 11 }, (_, i) =>
      makeProvider({
        id: i === 1 ? 'prov-cloud' : `p${i}`,
        name: i === 1 ? 'Cloud' : `Provider ${i}`,
        is_enabled: i !== 1,
      }),
    );
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue(providers),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(await screen.findByTestId('provider-row-prov-cloud')).toBeInTheDocument();
    await user.type(screen.getByLabelText(ru['models.search']), 'Cloud');
    expect(screen.queryByTestId('provider-row-p0')).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-row-prov-cloud')).toBeInTheDocument();

    await user.clear(screen.getByLabelText(ru['models.search']));
    await user.selectOptions(
      screen.getByLabelText(ru['models.filterStatus']),
      'off',
    );
    expect(screen.queryByTestId('provider-row-p0')).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-row-prov-cloud')).toBeInTheDocument();
  });

  it('shows an empty state on the providers tab when no providers exist', async () => {
    const api = adminClient();
    renderAt('/settings?section=models', api);

    expect(
      await screen.findByText(ru['models.emptyProviders']),
    ).toBeInTheDocument();
  });

  it('shows the not-found state when the provider search matches nothing', async () => {
    const providers = Array.from({ length: 11 }, (_, i) =>
      makeProvider({ id: `p${i}`, name: `Provider ${i}` }),
    );
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue(providers),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(await screen.findByTestId('provider-row-p0')).toBeInTheDocument();
    await user.type(screen.getByLabelText(ru['models.search']), 'zzz-no-match');
    expect(screen.getByText(ru['models.notFound'])).toBeInTheDocument();
  });

  it('checks a saved model via /model-configs/{id}/check and shows the result', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      checkModelConfig: vi.fn().mockResolvedValueOnce({
        ok: true,
        model_id: 'qwen4-35b-a3b',
        provider_id: 'prov1',
        config_id: 'cfg1',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 34,
        error_code: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    await user.click(await screen.findByTestId('config-test-cfg1'));
    expect(api.checkModelConfig).toHaveBeenCalledWith('cfg1');
    expect(api.testModelProvider).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.stateChecked'],
      ),
    );
    const check = screen.getByTestId('config-state-cfg1').querySelector('time');
    expect(check?.dateTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(ru['models.lastCheck']);
  });

  it('shows colleagues of a model from listColleagues and a dash when the list fails', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      listColleagues: vi.fn().mockResolvedValue([makeColleague()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    const row = await screen.findByTestId('model-row-cfg1');
    expect(within(row).getByText('1')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Qwen' }));
    await screen.findByRole('dialog', { name: 'Qwen' });
    await user.click(screen.getByTestId('pm-model-tab-colleagues'));
    expect(await screen.findByText(/@alice/)).toBeInTheDocument();
    expect(screen.getByText(ru['models.roleAi'])).toBeInTheDocument();
    const dialog = screen.getByRole('dialog', { name: 'Qwen' });
    const colleagueLink = within(dialog).getByRole('link', { name: /@alice/ });
    expect(colleagueLink).toHaveAttribute('href', '/colleagues/col1');
    // Avatar next to the colleague name.
    expect(within(dialog).getByRole('img', { name: 'Alice' })).toBeInTheDocument();
    // Hint: to change the model open the colleague profile + team link.
    expect(
      within(dialog).getByTestId('pm-model-colleagues-hint'),
    ).toHaveTextContent(ru['models.colleaguesNote']);
    expect(
      within(dialog).getByRole('link', { name: ru['models.colleaguesOpenTeam'] }),
    ).toHaveAttribute('href', '/team');
    await user.click(colleagueLink);
    await waitFor(() => expect(api.getColleague).toHaveBeenCalled());
    expect(dialog).not.toBeVisible();
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('dialog', { name: 'Qwen' })).toBeVisible();
    expect(screen.getByTestId('pm-model-tab-colleagues')).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps the model table working when colleagues are not readable', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      listColleagues: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    const row = await screen.findByTestId('model-row-cfg1');
    expect(within(row).getByText('—')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Qwen' }));
    await screen.findByRole('dialog', { name: 'Qwen' });
    await user.click(screen.getByTestId('pm-model-tab-colleagues'));
    expect(
      await screen.findByText(ru['error.insufficient_role']),
    ).toBeInTheDocument();
  });

  it('saves the default model flag (is_default)', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    await user.click(await screen.findByRole('button', { name: 'Qwen' }));
    await screen.findByRole('dialog', { name: 'Qwen' });
    // The default flag explains its real scope honestly, without promises.
    expect(screen.getByTestId('pm-model-default-hint')).toHaveTextContent(
      ru['models.isDefaultHelp'],
    );
    await user.click(screen.getByLabelText(ru['models.isDefault']));
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        is_default: true,
      }),
    );
  });

  it('removes the disabled «Discover models» button and its technical note', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    expect(screen.queryByTestId('pm-discover')).not.toBeInTheDocument();
    expect(screen.queryByText('Обнаружить модели')).not.toBeInTheDocument();
  });

  it('disables "+ Model" while no provider is enabled', async () => {
    const api = adminClient({
      listModelProviders: vi
        .fn()
        .mockResolvedValue([makeProvider({ is_enabled: false })]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    const button = screen.getByRole('button', { name: ru['models.addModel'] });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', ru['models.addModelHint']);
  });

  it('asks for confirmation before discarding unsaved changes', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.type(screen.getByLabelText(ru['models.providerName']), 'x');

    await user.click(screen.getByTestId('pm-drawer-close'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['models.dirtyTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.dirtyConfirm'] }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: ru['models.providerEditor'] }),
      ).not.toBeInTheDocument(),
    );
  });

  it('checks a new Anthropic provider without discover_only or model_id', async () => {
    const test = vi.fn().mockResolvedValueOnce({
      ok: true,
      method: 'models_list',
      latency_ms: 20,
      error_code: null,
      models_discovered: 2,
    });
    const api = adminClient({ listModelProviders: vi.fn().mockResolvedValue([]), testModelProviderDraft: test });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await user.click(await screen.findByTestId('pm-add-provider'));
    await user.selectOptions(screen.getByLabelText(ru['models.kindLabel']), 'anthropic_messages');
    await user.type(screen.getByLabelText(ru['models.baseUrl']), 'https://api.anthropic.com/v1');
    await user.type(screen.getByLabelText(ru['models.apiKey']), 'fixture');
    // Anthropic supports only the API key: no choose list, no disabled select.
    expect(screen.getByTestId('pm-auth-single')).toHaveTextContent(ru['models.authApiKey']);
    await user.click(screen.getByTestId('pm-provider-test'));
    expect(test).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'anthropic_messages',
      api_key: 'fixture',
    }));
    expect(test.mock.calls[0][0]).not.toHaveProperty('discover_only');
    expect(test.mock.calls[0][0]).not.toHaveProperty('model_id');
    expect(api.createModelProvider).not.toHaveBeenCalled();
  });
});

describe('settings: FIN-01.3 C2 — model catalog and model card', () => {
  const fmt = (n: number) => n.toLocaleString('ru');
  /** toHaveTextContent нормализует пробелы; сравнение по нормализованной строке. */
  const norm = (text: string) => text.replace(/[\s ]+/g, ' ');
  const expectText = (element: HTMLElement | null, text: string) => {
    expect(norm(element?.textContent ?? '')).toContain(norm(text));
  };

  function modelApi(overrides: Record<string, unknown> = {}) {
    return adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      ...overrides,
    });
  }

  async function openModelCard(
    user: ReturnType<typeof userEvent.setup>,
    name = 'Qwen',
  ) {
    await openModelsTab(user);
    await user.click(await screen.findByRole('button', { name }));
    await screen.findByRole('dialog', { name });
  }

  it('catalog shows Activity, Availability and Check columns with no horizontal "Status" mix', async () => {
    const api = modelApi();
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    const row = await screen.findByTestId('model-row-cfg1');
    expect(within(row).getByTestId('config-activity-cfg1')).toBeInTheDocument();
    expect(within(row).getByTestId('config-state-cfg1')).toHaveTextContent(
      ru['models.availNotChecked'],
    );
    expect(within(row).getByTestId('config-test-cfg1')).toHaveTextContent(
      ru['models.testAction'],
    );
    // The old «Статус» column header is gone.
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).not.toContain(ru['models.colStatus']);
    expect(headers).toContain(ru['models.colAvailability']);
    expect(headers).toContain(ru['models.colCheck']);
    expect(headers).toContain(ru['models.colActivity']);
  });

  it('catalog search accepts the «Найти модель…» placeholder once more than ten models exist', async () => {
    const configs = Array.from({ length: 11 }, (_, i) =>
      makeConfig({ id: `c${i}`, model_id: `m-${i}`, display_name: `Model ${i}` }),
    );
    const api = modelApi({ listModelConfigs: vi.fn().mockResolvedValue(configs) });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelsTab(user);
    const search = await screen.findByPlaceholderText(ru['models.searchModelAction']);
    expect(search).toBeInTheDocument();
    await user.type(search, 'm-7');
    expect(screen.getByTestId('model-row-c7')).toBeInTheDocument();
    expect(screen.queryByTestId('model-row-c0')).not.toBeInTheDocument();
  });

  it('marks the check as «Проверяем…» while running and replaces the previous green with an error', async () => {
    let resolveCheck: ((v: unknown) => void) | null = null;
    const checkModelConfig = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        config_id: 'cfg1',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 34,
        error_code: null,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve;
          }),
      );
    const api = modelApi({ checkModelConfig });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelsTab(user);

    await user.click(await screen.findByTestId('config-test-cfg1'));
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.availOk'],
      ),
    );

    await user.click(screen.getByTestId('config-test-cfg1'));
    // While the call is in flight the row says «Проверяем…».
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.testingModel'],
      ),
    );
    resolveCheck!({
      ok: false,
      config_id: 'cfg1',
      checked_at: '2026-01-02T10:01:00+00:00',
      duration_ms: 12,
      error_code: 'access_denied',
      error_detail: 'no',
    });
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.availError'],
      ),
    );
    // The previous green is not left: the status is the error, not ok.
    expect(screen.getByTestId('config-state-cfg1')).not.toHaveTextContent(
      ru['models.availOk'],
    );
    expect(screen.getByTestId('config-reason-cfg1')).toHaveTextContent(
      ru['models.reason.access_denied'],
    );
    expect(screen.getByTestId('config-duration-cfg1')).toHaveTextContent('12');
  });

  it('shows all active models including unchecked ones without extra filters', async () => {
    const configs = Array.from({ length: 11 }, (_, i) =>
      makeConfig({ id: `c${i}`, model_id: `m-${i}`, display_name: `Model ${i}` }),
    );
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue(configs),
      checkModelConfig: vi.fn().mockResolvedValue({
        ok: true,
        config_id: 'c0',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 20,
        error_code: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelsTab(user);
    await user.click(await screen.findByTestId('config-test-c0'));
    await waitFor(() =>
      expect(screen.getByTestId('config-state-c0')).toHaveTextContent(
        ru['models.availOk'],
      ),
    );
    expect(screen.queryByLabelText(ru['models.filterAvailability'])).not.toBeInTheDocument();
    expect(screen.queryByTestId('pm-model-only-active')).not.toBeInTheDocument();
    expect(screen.getByTestId('model-row-c0')).toBeInTheDocument();
    expect(screen.getByTestId('model-row-c1')).toBeInTheDocument();
  });

  it('syncs the check status between the catalog and the open model card', async () => {
    const api = modelApi({
      checkModelConfig: vi.fn().mockResolvedValue({
        ok: true,
        config_id: 'cfg1',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 34,
        error_code: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    // Run the check from the card; the catalog row behind it must update too.
    await user.click(screen.getByTestId('pm-model-test'));
    const dialog = await screen.findByRole('dialog', { name: ru['models.testConfirmTitle'] });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.testConfirmAction'] }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.availOk'],
      ),
    );
    expect(api.checkModelConfig).toHaveBeenCalledWith('cfg1');
  });

  it('model card has a single «Модель активна» switch and read-only provider/model_id', async () => {
    const api = modelApi();
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    expect(screen.getByTestId('pm-master-model')).toBeChecked();
    const provider = screen.getByTestId('pm-model-provider-readonly');
    expect(provider).toHaveAttribute('readonly');
    const modelId = screen.getByTestId('pm-model-id');
    expect(modelId).toHaveAttribute('readonly');
    expect(screen.queryByText(ru['models.providerReadOnly'])).not.toBeInTheDocument();
    expect(screen.queryByText(ru['models.modelIdReadOnly'])).not.toBeInTheDocument();
  });

  it('capabilities tab shows the four strict statuses across six capabilities', async () => {
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({
          capabilities: {
            text: true,
            images: false,
            tools: true,
            verified: { tools: true },
          },
        }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.click(screen.getByTestId('pm-model-tab-caps'));

    // Verified → supported (only when explicitly confirmed).
    expect(screen.getByTestId('cap-tools-status')).toHaveTextContent(
      ru['models.cap.supported'],
    );
    // Declared true → declared, not verified.
    expect(screen.getByTestId('cap-text-status')).toHaveTextContent(
      ru['models.cap.declared'],
    );
    // false → not supported.
    expect(screen.getByTestId('cap-images-status')).toHaveTextContent(
      ru['models.cap.unsupported'],
    );
    // Missing key → no data.
    expect(screen.getByTestId('cap-json-status')).toHaveTextContent(
      ru['models.cap.unknown'],
    );
    expect(screen.getByTestId('cap-streaming-status')).toHaveTextContent(
      ru['models.cap.unknown'],
    );
    expect(screen.getByTestId('cap-reasoning-status')).toHaveTextContent(
      ru['models.cap.unknown'],
    );
    // All six capabilities are listed.
    for (const key of ['text', 'images', 'tools', 'json', 'streaming', 'reasoning']) {
      expect(screen.getByTestId(`cap-${key}`)).toBeInTheDocument();
    }
  });

  it('prices: free model hides currency and fields and sends explicit zeros', async () => {
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({ cost_input_per_1k: null, cost_output_per_1k: null }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.click(screen.getByTestId('pm-model-tab-prices'));

    await user.click(screen.getByTestId('pm-model-free'));
    expect(screen.queryByTestId('pm-model-currency')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pm-model-cost-in')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        cost_input_per_1k: 0,
        cost_output_per_1k: 0,
      }),
    );
  });

  it('prices: empty fields mean unknown (null), not zero', async () => {
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({ cost_input_per_1k: '0.5', cost_output_per_1k: '1.5' }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.click(screen.getByTestId('pm-model-tab-prices'));

    await user.clear(screen.getByTestId('pm-model-cost-in'));
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        cost_input_per_1k: null,
      }),
    );
  });

  it('prices: switches 1k ↔ 1M exactly and saves the per-1k value', async () => {
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({
          cost_input_per_1k: '0.123456',
          cost_output_per_1k: '0.000001',
        }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.click(screen.getByTestId('pm-model-tab-prices'));

    expect(screen.getByTestId('pm-model-cost-in')).toHaveValue('0.123456');
    await user.selectOptions(screen.getByTestId('pm-model-price-unit'), '1M');
    expect(screen.getByTestId('pm-model-cost-in')).toHaveValue('123.456');
    expect(screen.getByTestId('pm-model-cost-out')).toHaveValue('0.001');
    await user.selectOptions(screen.getByTestId('pm-model-price-unit'), '1k');
    expect(screen.getByTestId('pm-model-cost-in')).toHaveValue('0.123456');
    expect(screen.getByTestId('pm-model-cost-out')).toHaveValue('0.000001');

    // Entering per-1M is converted back to the exact per-1k value.
    await user.selectOptions(screen.getByTestId('pm-model-price-unit'), '1M');
    await user.clear(screen.getByTestId('pm-model-cost-in'));
    await user.type(screen.getByTestId('pm-model-cost-in'), '12.345');
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        cost_input_per_1k: 0.012345,
      }),
    );
  });

  it('prices: rejects per-1M input with too many digits instead of rounding', async () => {
    const api = modelApi({
      listModelConfigs: vi
        .fn()
        .mockResolvedValue([
          makeConfig({ cost_input_per_1k: '0.5', cost_output_per_1k: '1.5' }),
        ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.click(screen.getByTestId('pm-model-tab-prices'));
    await user.selectOptions(screen.getByTestId('pm-model-price-unit'), '1M');
    await user.type(screen.getByTestId('pm-model-cost-in'), '0.1234');
    expect(screen.getByTestId('pm-model-cost-error')).toHaveTextContent(
      ru['models.errCostPrecision'].replace('{digits}', '3'),
    );
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    expect(api.patchModelConfig).not.toHaveBeenCalled();
  });

  it('prices: a subscription (chatgpt_plan) model shows «Входит в подписку», no free checkbox', async () => {
    const planProvider = makeProvider({
      id: 'prov1',
      kind: 'chatgpt_plan',
      auth_methods: ['account'],
      project_id: 'p1',
      models_total: 1,
      models_enabled: 1,
    });
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([planProvider]),
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({ cost_input_per_1k: null, cost_output_per_1k: null }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    // The plan model is managed through its provider card.
    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(screen.getByTestId('pm-provider-tab-models'));
    await user.click(await screen.findByTestId('provider-catalog-row-cfg1').then((row) =>
      within(row).getByRole('button'),
    ));
    await screen.findByRole('dialog', { name: 'Qwen' });
    await user.click(screen.getByTestId('pm-model-tab-prices'));
    expect(screen.getByTestId('pm-model-subscription-note')).toHaveTextContent(
      ru['models.subscriptionPriceNote'],
    );
    expect(screen.queryByTestId('pm-model-free')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pm-model-cost-in')).not.toBeInTheDocument();
  });

  it('check runs from the card with a cost warning and keeps unsaved edits', async () => {
    const api = modelApi({
      checkModelConfig: vi.fn().mockResolvedValue({
        ok: true,
        config_id: 'cfg1',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 34,
        error_code: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    // Unsaved edit in the settings tab.
    const nameInput = screen.getByLabelText(ru['models.displayName']);
    await user.clear(nameInput);
    await user.type(nameInput, 'Qwen edited');

    // The check button warns about the spend and asks for confirmation.
    await user.click(screen.getByTestId('pm-model-test'));
    const confirm = await screen.findByRole('dialog', {
      name: ru['models.testConfirmTitle'],
    });
    expect(confirm).toHaveTextContent(ru['models.testWarn']);
    expect(confirm).toHaveTextContent(ru['models.testSavedOnly']);
    await user.click(
      within(confirm).getByRole('button', { name: ru['models.testConfirmAction'] }),
    );

    // Result is expanded in the «Настройки» block without losing the unsaved edit.
    await waitFor(() =>
      expect(screen.getByTestId('pm-model-test-result')).toHaveTextContent(
        ru['models.testPassed'],
      ),
    );
    expect(screen.getByLabelText(ru['models.displayName'])).toHaveValue(
      'Qwen edited',
    );
    expect(screen.getByTestId('pm-model-test-duration')).toHaveTextContent('34');
    expect(screen.getByTestId('pm-model-test-version')).toHaveTextContent(
      ru['models.testSavedVersion'],
    );
  });

  it('check warns that only the saved configuration is checked when edits are unsaved', async () => {
    const api = modelApi();
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    await user.type(screen.getByLabelText(ru['models.displayName']), '!');
    expect(screen.getByTestId('pm-model-test-saved-only')).toHaveTextContent(
      ru['models.testSavedOnly'],
    );
    expect(screen.getByTestId('pm-model-test-warn')).toHaveTextContent(
      ru['models.testWarn'],
    );
  });

  it('check started from another tab opens Settings with the result and keeps unsaved edits', async () => {
    const api = modelApi({
      checkModelConfig: vi.fn().mockResolvedValue({
        ok: true,
        config_id: 'cfg1',
        checked_at: '2026-01-02T10:00:00+00:00',
        duration_ms: 34,
        error_code: null,
      }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    // Unsaved edit, then switch to the prices tab and run the check from there.
    await user.type(screen.getByLabelText(ru['models.displayName']), '!');
    await user.click(screen.getByTestId('pm-model-tab-prices'));
    await user.click(screen.getByTestId('pm-model-test'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['models.testConfirmTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.testConfirmAction'] }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('pm-model-test-result')).toHaveTextContent(
        ru['models.testPassed'],
      ),
    );
    // Settings tab is active and the unsaved edit is intact.
    expect(screen.getByTestId('pm-model-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText(ru['models.displayName'])).toHaveValue('Qwen!');
  });

  it('check from the card: an error replaces the previous green result', async () => {
    const api = modelApi({
      checkModelConfig: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          config_id: 'cfg1',
          checked_at: '2026-01-02T10:00:00+00:00',
          duration_ms: 34,
          error_code: null,
        })
        .mockResolvedValueOnce({
          ok: false,
          config_id: 'cfg1',
          checked_at: '2026-01-02T10:01:00+00:00',
          duration_ms: 10,
          error_code: 'limit_exhausted',
          error_detail: 'length',
        }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    await user.click(screen.getByTestId('pm-model-test'));
    let dialog = await screen.findByRole('dialog', {
      name: ru['models.testConfirmTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.testConfirmAction'] }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('pm-model-test-result')).toHaveAttribute(
        'data-ok',
        'true',
      ),
    );

    await user.click(screen.getByTestId('pm-model-test'));
    dialog = await screen.findByRole('dialog', {
      name: ru['models.testConfirmTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.testConfirmAction'] }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('pm-model-test-result')).toHaveAttribute(
        'data-ok',
        'false',
      ),
    );
    expect(screen.getByTestId('pm-model-test-reason')).toHaveTextContent(
      ru['models.reason.limit_exhausted'],
    );
    expect(screen.getByTestId('pm-model-test-code')).toHaveTextContent(
      'limit_exhausted',
    );
  });

  it('testing block is inside Settings, not a separate tab', async () => {
    const api = modelApi();
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    expect(screen.queryByTestId('pm-model-tab-test')).not.toBeInTheDocument();
    expect(screen.getByTestId('pm-model-testing')).toBeInTheDocument();
    expect(screen.getByTestId('pm-model-test-warn')).toBeInTheDocument();
  });

  it('a new unsaved model asks to save first before checking', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelsTab(user);
    await user.click(screen.getByRole('button', { name: ru['models.addModel'] }));
    await screen.findByRole('dialog', { name: ru['models.newConfig'] });
    expect(screen.getByTestId('pm-model-test-save-first')).toHaveTextContent(
      ru['models.testSaveFirst'],
    );
    expect(screen.getByTestId('pm-model-test')).toBeDisabled();
  });

  it('context slider has the 8K…1M stops, a precise field, and syncs both ways', async () => {
    const api = modelApi();
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    const slider = screen.getByTestId('pm-model-context-slider');
    const ticks = Array.from(document.querySelectorAll('.pm-slider-tick')).map(
      (n) => n.textContent,
    );
    expect(ticks).toEqual(['8К', '16К', '32К', '64К', '128К', '256К', '512К', '1М']);
    expect(slider).toHaveAttribute('max', '7');

    // Move the slider: the precise field follows.
    fireEvent.change(slider, { target: { value: '3' } });
    expect(screen.getByTestId('pm-model-context')).toHaveValue(65536);

    // Type a value out of the scale: the slider snaps visually but the value stays exact.
    await user.clear(screen.getByTestId('pm-model-context'));
    await user.type(screen.getByTestId('pm-model-context'), '10000');
    expect(screen.getByTestId('pm-model-context')).toHaveValue(10000);
    expectText(
      screen.getByTestId('pm-model-context-chosen'),
      ru['models.contextChosen'].replace('{n}', fmt(10000)),
    );
  });

  it('declared context limits the slider and the field and shows the declared maximum', async () => {
    const api = modelApi({
      listModelConfigs: vi
        .fn()
        .mockResolvedValue([
          makeConfig({ context_window: 8192, context_window_declared: 10000 }),
        ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    expect(screen.getByTestId('pm-model-declared')).toHaveValue(10000);
    const slider = screen.getByTestId('pm-model-context-slider');
    // The last stop is the exact non-binary maximum.
    const ticks = Array.from(document.querySelectorAll('.pm-slider-tick')).map((n) => n.textContent);
    expect(ticks).toEqual(['8К', 'Макс.']);
    expect(slider).toHaveAttribute('max', '1');

    // Typing above the declared maximum shows a message and does not save.
    await user.clear(screen.getByTestId('pm-model-context'));
    await user.type(screen.getByTestId('pm-model-context'), '16000');
    expectText(
      screen.getByTestId('pm-model-context-exceeds'),
      ru['models.errContextExceedsDeclared'].replace('{declared}', fmt(10000)),
    );
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    expect(api.patchModelConfig).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: ru['gateway.save'] })).toBeDisabled();
    fireEvent.change(slider, { target: { value: '0' } });
    fireEvent.change(slider, { target: { value: '1' } });
    expect(screen.getByTestId('pm-model-context')).toHaveValue(10000);
    expect(screen.getByRole('button', { name: ru['gateway.save'] })).toBeEnabled();
  });

  it('shows «заявленный максимум неизвестен» when declared is empty and does not substitute 8192 as characteristic', async () => {
    const api = modelApi({
      listModelConfigs: vi
        .fn()
        .mockResolvedValue([
          makeConfig({ context_window: 8192, context_window_declared: null }),
        ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);
    expect(
      screen.queryByText(ru['models.declaredUnknownNote']),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('limit-declared')).toHaveTextContent(
      ru['models.limitUnknown'],
    );
  });

  it('effective limits block shows the server limits with units and source', async () => {
    const api = modelApi({
      listModelConfigs: vi.fn().mockResolvedValue([
        makeConfig({
          context_window: 262144,
          context_window_declared: 262144,
          max_output_tokens: 4096,
          limits: {
            declared: 262144,
            chosen: 262144,
            system_limit: null,
            reserve: 512,
            effective_context: 262144,
            effective_prompt: 261632,
            limited_by: 'model',
            max_output: { model: 4096, provider: 1024, colleague: 64, effective: 64 },
          },
        }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    expectText(screen.getByTestId('limit-declared'), fmt(262144));
    expectText(screen.getByTestId('limit-chosen'), fmt(262144));
    expect(screen.queryByTestId('limit-system')).not.toBeInTheDocument();
    expectText(screen.getByTestId('limit-reserve'), '512');
    expectText(screen.getByTestId('limit-effective-context'), fmt(262144));
    expectText(screen.getByTestId('limit-effective-prompt'), fmt(261632));
    expectText(screen.getByTestId('limit-limited-by'), ru['models.limitByModel']);
    expectText(screen.getByTestId('limit-max-output-model'), fmt(4096));
    expectText(screen.getByTestId('limit-max-output-provider'), fmt(1024));
    expectText(screen.getByTestId('limit-max-output-colleague'), '64');
    expectText(screen.getByTestId('limit-max-output-effective'), '64');
    expect(screen.getByTestId('limit-chosen').closest('details')).not.toHaveAttribute('open');
  });

  it('saves context_window, context_window_declared and max_output_tokens via PATCH', async () => {
    const api = modelApi({
      listModelConfigs: vi
        .fn()
        .mockResolvedValue([
          makeConfig({
            context_window: 8192,
            context_window_declared: null,
            max_output_tokens: null,
          }),
        ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelCard(user);

    await user.type(screen.getByTestId('pm-model-declared'), '65536');
    await user.clear(screen.getByTestId('pm-model-context'));
    await user.type(screen.getByTestId('pm-model-context'), '32768');
    await user.type(screen.getByTestId('pm-model-max-output'), '2048');
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        context_window: 32768,
        context_window_declared: 65536,
        max_output_tokens: 2048,
      }),
    );
  });

  it('provider card has no max_output_tokens field', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    expect(screen.queryByLabelText(ru['models.maxTokens'])).not.toBeInTheDocument();
    expect(screen.queryByText(ru['models.maxTokens'])).not.toBeInTheDocument();
  });

  it('creates a new model with limits fields', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([makeConfig()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);
    await openModelsTab(user);
    await screen.findByText(ru['models.emptyConfigs']);
    await user.click(screen.getByRole('button', { name: ru['models.addModel'] }));
    await screen.findByRole('dialog', { name: ru['models.newConfig'] });
    await user.type(screen.getByLabelText(ru['models.displayName']), 'Qwen2');
    await user.type(screen.getByLabelText(ru['models.modelId']), 'qwen-new');
    await user.type(screen.getByTestId('pm-model-declared'), '131072');
    await user.clear(screen.getByTestId('pm-model-context'));
    await user.type(screen.getByTestId('pm-model-context'), '65536');
    await user.type(screen.getByTestId('pm-model-max-output'), '4096');
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.createModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_id: 'prov1',
          model_id: 'qwen-new',
          context_window: 65536,
          context_window_declared: 131072,
          max_output_tokens: 4096,
        }),
      ),
    );
  });
});

describe('settings: ChatGPT plan device-code sign-in', () => {
  const planProvider = makeProvider({
    id: 'plan1',
    name: 'ChatGPT · Alpha',
    kind: 'chatgpt_plan',
    auth_methods: ['account'],
    project_id: 'p1',
    base_url: 'https://api.openai.com/v1',
    models_total: 1,
    models_enabled: 1,
  });

  function deviceApi(overrides: Record<string, unknown> = {}) {
    return adminClient({
      listModelProviders: vi.fn().mockResolvedValue([planProvider]),
      ...overrides,
    });
  }

  it('shows a blank API key for an account connection without changing it on cancel', async () => {
    const user = userEvent.setup();
    const api = deviceApi();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({enabled:true, connected:true}))));
    renderAt('/settings?section=models', api);
    await user.click(await screen.findByTestId('provider-row-plan1'));
    const method = screen.getByLabelText(ru['models.authLabel']);
    await user.selectOptions(method, 'api_key');
    expect(screen.getByLabelText(ru['models.apiKey'])).toHaveValue('');
    expect(screen.getByRole('button', {name: ru['gateway.save']})).toBeDisabled();
    await user.type(screen.getByLabelText(ru['models.apiKey']), 'temporary');
    await user.selectOptions(method, 'account');
    expect(screen.queryByLabelText(ru['models.apiKey'])).not.toBeInTheDocument();
    await user.selectOptions(method, 'api_key');
    expect(screen.getByLabelText(ru['models.apiKey'])).toHaveValue('');
    expect(api.patchModelProvider).not.toHaveBeenCalled();
  });

  it('confirms the saved account scope once without requesting a device code', async () => {
    const user = userEvent.setup();
    let shared = false;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/confirm-scope')) {
        expect(JSON.parse(String(init.body))).toEqual({consent: true, shared: true, consent_version: 'version-one'});
        shared = true;
      }
      return new Response(JSON.stringify({enabled:true, connected:true, shared_consent:shared, consent_version:'version-one'}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());
    await user.click(await screen.findByTestId('provider-row-plan1'));
    await user.click(await screen.findByTestId('chatplan-authorize'));
    expect(screen.getByTestId('chatplan-start')).toBeDisabled();
    await user.click(screen.getByRole('checkbox', {name: ru['chatplan.consent']}));
    await user.click(screen.getByTestId('chatplan-start'));
    await waitFor(() => expect(shared).toBe(true));
    expect(fetchMock.mock.calls.every(([url]) => url.endsWith('/status') || url.endsWith('/confirm-scope'))).toBe(true);
  });

  it('offers sign-in in the shared Responses form without requiring a project', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({enabled:true, connected:false})));
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());
    await user.click(await screen.findByTestId('pm-add-provider'));
    await user.type(screen.getByLabelText(ru['models.providerName']), 'Synthetic');
    await user.selectOptions(screen.getByLabelText(ru['models.kindLabel']), 'openai_responses');
    expect(screen.getByLabelText(ru['models.apiKey'])).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(ru['models.authLabel']), 'account');
    expect(screen.queryByLabelText(ru['models.apiKey'])).not.toBeInTheDocument();
    expect(await screen.findByTestId('chatplan-authorize')).toBeEnabled();
    expect(screen.queryByText(ru['chatplan.consent'])).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows the code, link, countdown, opens the page and copies the code', async () => {
    const user = userEvent.setup();
    const popup = vi.spyOn(window, 'open');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const action = url.split('?')[0].split('/').pop()!;
      if (action === 'poll') {
        return new Response(JSON.stringify({ state: 'pending', user_code: 'WXYZ-9876', remaining_s: 599, interval: 3 }));
      }
      const outcomes: Record<string, unknown> = {
        status: { enabled: true, connected: false, participant_id: 'actor', revision: null,
          model: null, provider_id: null, account_email: null, plan_type: null, reason: null },
        start: { operation_id: 'op-1', user_code: 'WXYZ-9876',
          verification_url: 'https://auth.openai.com/codex/device', interval: 3, expires_in: 600 },
      };
      expect(init.method).toBe('POST');
      return new Response(JSON.stringify(outcomes[action]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    expect(screen.queryByText(ru['chatplan.consent'])).not.toBeInTheDocument();
    await user.click(await screen.findByTestId('chatplan-authorize'));
    const consent = screen.getByRole('checkbox', { name: ru['chatplan.consent'] });
    const startButton = screen.getByTestId('chatplan-start');
    expect(startButton).toBeDisabled();
    await user.click(consent);
    await user.click(startButton);
    expect(await screen.findByTestId('chatplan-code')).toHaveTextContent('WXYZ-9876');
    const open = screen.getByTestId('chatplan-open');
    expect(open).toHaveAttribute('href', 'https://auth.openai.com/codex/device');
    expect(open).toHaveAttribute('target', '_blank');
    expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    await user.click(screen.getByTestId('chatplan-copy'));
    expect(writeText).toHaveBeenCalledWith('WXYZ-9876');
    expect(screen.getByTestId('chatplan-countdown').textContent).toMatch(/09:5\d/);
    expect(popup).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toMatch(/AppTrek-SignIn|chatgpt-callback|18089/);
    // The operation id is remembered for a reload of the page.
    expect(sessionStorage.getItem('provider_op:plan1')).toBe('op-1');
  });

  it('poll pending → authorized → account without project assignment', async () => {
    const user = userEvent.setup();
    let connected = false;
    let polls = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const action = url.split('?')[0].split('/').pop()!;
      if (action === 'finish') {
        expect(JSON.parse(String(init.body))).toEqual({
          name: planProvider.name, timeout_seconds: planProvider.timeout_seconds, operation_id: 'op-1',
        });
        connected = true;
        return new Response(JSON.stringify({ connected: true, provider_id: 'plan1', catalog_ok: true }));
      }
      if (action === 'poll') {
        expect(JSON.parse(String(init.body))).toEqual({ operation_id: 'op-1' });
        polls += 1;
        return new Response(JSON.stringify(polls === 1
          ? { state: 'pending', user_code: 'ABCD-1234', remaining_s: 120, interval: 2 }
          : { state: 'authorized', remaining_s: 0, interval: 0 }));
      }
      if (action === 'models') {
        expect(url).toContain('operation_id=op-1');
      }
      const outcomes: Record<string, unknown> = {
        status: { enabled: true, connected, participant_id: 'actor', revision: 'rev-1',
          model: connected ? 'gpt-5-mini' : null, provider_id: connected ? 'plan1' : null,
          account_email: connected ? 'owner@example.com' : null,
          plan_type: connected ? 'plus' : null, reason: null },
        start: { operation_id: 'op-1', user_code: 'ABCD-1234',
          verification_url: 'https://auth.openai.com/codex/device', interval: 2, expires_in: 120 },
        models: { models: ['gpt-5-codex', 'gpt-5-mini'], names: { 'gpt-5-codex': 'GPT-5 Codex', 'gpt-5-mini': 'GPT-5 mini' } },
        select: { connected: true, model: 'gpt-5-codex' },
      };
      return new Response(JSON.stringify(outcomes[action]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(await screen.findByTestId('chatplan-authorize'));
    await user.click(screen.getByRole('checkbox', { name: ru['chatplan.consent'] }));
    await user.click(screen.getByTestId('chatplan-start'));
    const details = (await screen.findByText(/Аккаунт · Вход выполнен/, {}, {timeout: 5000})).closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('owner@example.com');
    expect(screen.queryByText(ru['chatplan.toDiscussions'])).not.toBeInTheDocument();
    expect(screen.queryByText(ru['chatplan.consent'])).not.toBeInTheDocument();
    expect(screen.queryByTestId('chatplan-assign')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([url]) => url.includes('/model-accounts/plan1/'))).toBe(true);
    // No manual-model advice for the account provider.
    expect(screen.queryByText(/добавьте модель вручную/)).not.toBeInTheDocument();
  });

  it('shows «Код истёк» and re-runs sign-in by «Повторить вход»', async () => {
    const user = userEvent.setup();
    let started = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const action = url.split('?')[0].split('/').pop()!;
      if (action === 'poll') {
        return new Response(JSON.stringify(started < 2
          ? { state: 'expired', remaining_s: 0, interval: 0, error: 'chatgpt_expired' }
          : { state: 'pending', user_code: 'CODE-0001', remaining_s: 60, interval: 2 }));
      }
      if (action === 'start') started += 1;
      const outcomes: Record<string, unknown> = {
        status: { enabled: true, connected: false, participant_id: 'actor', revision: null,
          model: null, provider_id: null, account_email: null, plan_type: null, reason: null },
        start: { operation_id: `op-${started}`, user_code: 'CODE-0001',
          verification_url: 'https://auth.openai.com/codex/device', interval: 2, expires_in: 60 },
      };
      expect(init.method).toBe('POST');
      return new Response(JSON.stringify(outcomes[action]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(await screen.findByTestId('chatplan-authorize'));
    await user.click(screen.getByRole('checkbox', { name: ru['chatplan.consent'] }));
    await user.click(screen.getByTestId('chatplan-start'));
    const ended = await screen.findByTestId('chatplan-ended');
    expect(ended).toHaveTextContent(ru['chatplan.expired']);
    await user.click(screen.getByTestId('chatplan-retry'));
    await waitFor(() => expect(started).toBe(2));
    expect(await screen.findByTestId('chatplan-code')).toHaveTextContent('CODE-0001');
    // The operation id is refreshed after a retry.
    expect(sessionStorage.getItem('provider_op:plan1')).toBe('op-2');
  });

  it('cancels the waiting attempt and clears the stored operation', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const action = url.split('?')[0].split('/').pop()!;
      if (action === 'poll') {
        return new Response(JSON.stringify({ state: 'pending', user_code: 'CODE-0002', remaining_s: 30, interval: 2 }));
      }
      if (action === 'cancel') {
        expect(JSON.parse(String(init.body))).toEqual({ operation_id: 'op-1' });
        return new Response(JSON.stringify({ revocation_pending: true }));
      }
      const outcomes: Record<string, unknown> = {
        status: { enabled: true, connected: false, participant_id: 'actor', revision: null,
          model: null, provider_id: null, account_email: null, plan_type: null, reason: null },
        start: { operation_id: 'op-1', user_code: 'CODE-0002',
          verification_url: 'https://auth.openai.com/codex/device', interval: 2, expires_in: 30 },
      };
      return new Response(JSON.stringify(outcomes[action]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(await screen.findByTestId('chatplan-authorize'));
    await user.click(screen.getByRole('checkbox', { name: ru['chatplan.consent'] }));
    await user.click(screen.getByTestId('chatplan-start'));
    expect(await screen.findByTestId('chatplan-code')).toBeInTheDocument();
    await user.click(screen.getByTestId('chatplan-cancel'));
    await waitFor(() =>
      expect(screen.queryByTestId('chatplan-waiting')).not.toBeInTheDocument(),
    );
    expect(sessionStorage.getItem('provider_op:plan1')).toBeNull();
    expect(screen.queryByTestId('chatplan-start')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('chatplan-authorize'));
    expect(screen.getByTestId('chatplan-start')).toBeInTheDocument();
    expect(await screen.findByTestId('chatplan-revocation-pending')).toHaveTextContent(
      ru['chatplan.revocationPending'],
    );
  });

  it('disconnects only after confirmation and distinguishes pending revocation', async () => {
    const user = userEvent.setup();
    let disconnected = false;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url.startsWith('http://127.0.0.1:18089')).toBe(false);
      const action = url.split('?')[0].split('/').pop()!;
      if (action === 'disconnect') {
        disconnected = true;
        return new Response(JSON.stringify({ connected: false, revocation_pending: true }));
      }
      const outcomes: Record<string, unknown> = {
        status: { enabled: true, connected: !disconnected, participant_id: 'actor', revision: 'rev-1',
          model: 'gpt-5-codex', provider_id: disconnected ? null : 'plan1',
          account_email: disconnected ? null : 'owner@example.com', plan_type: disconnected ? null : 'plus', reason: null },
      };
      expect(init.method).toBe('POST');
      return new Response(JSON.stringify(outcomes[action]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings?section=models', deviceApi());

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    await user.click(await screen.findByText(/Аккаунт · Вход выполнен/));
    await user.click(await screen.findByTestId('chatplan-disconnect'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['chatplan.disconnectTitle'],
    });
    expect(dialog).toHaveTextContent(/Запросы через эту подписку остановятся/);
    expect(dialog).toHaveTextContent(/удалит локальный доступ/);
    // Nothing is called before confirmation.
    expect(disconnected).toBe(false);
    await user.click(
      within(dialog).getByRole('button', { name: ru['chatplan.disconnectConfirm'] }),
    );
    expect(await screen.findByTestId('chatplan-revocation-pending')).toHaveTextContent(
      ru['chatplan.revocationPending'],
    );
    expect(await screen.findByTestId('chatplan-authorize')).toBeEnabled();
  });

  it('shows the provider master switch for the chatgpt_plan provider and pauses without losing auth', async () => {
    const api = deviceApi({
      listModelProviders: vi.fn().mockResolvedValue([planProvider]),
      patchModelProvider: vi.fn().mockResolvedValue({ ...planProvider, is_enabled: false }),
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      enabled: true, connected: true, participant_id: 'actor', revision: 'rev-1',
      model: 'gpt-5-codex', provider_id: 'plan1', account_email: 'owner@example.com',
      plan_type: 'plus', reason: null,
    })));
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-plan1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });
    expect(await screen.findByTestId('pm-master-provider')).toBeChecked();
    await user.click(screen.getByTestId('pm-master-provider'));
    await waitFor(() =>
      expect(api.patchModelProvider).toHaveBeenCalledWith('plan1', { is_enabled: false }),
    );
  });
});
