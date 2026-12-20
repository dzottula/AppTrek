import { describe, it, expect, vi } from 'vitest';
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
  makeProvider,
  testMe,
} from '../test-utils';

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
      const keyInput = screen.getByLabelText(ru['models.apiKey']);
      expect(keyInput).toHaveAttribute('type', 'password');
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

  it('runs the connection test from the editor and reports the result in a toast', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      testModelProvider: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          latency_ms: 12,
          error_code: null,
          models_discovered: 3,
        })
        .mockResolvedValueOnce({ ok: true, latency_ms: 34, error_code: null })
        .mockRejectedValueOnce(new ApiError(502, 'provider_unavailable', 'boom')),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    await user.click(screen.getByTestId('pm-provider-test'));
    expect(
      await screen.findByText(`${ru['models.testPassed']} · 12 ms`),
    ).toBeInTheDocument();
    // «Найдено N …» идёт второй строкой отдельным элементом меньшего шрифта.
    expect(
      await screen.findByText(ru['models.modelsFoundFew'].replace('{count}', '3')),
    ).toHaveClass('toast-detail');
    expect(api.testModelProvider).toHaveBeenCalledWith('prov1');

    await user.click(screen.getByTestId('pm-provider-test'));
    const secondLine = await screen.findByText(
      `${ru['models.testPassed']} · 34 ms`,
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

      const nameInput = screen.getByLabelText(ru['models.providerName']);
      await user.clear(nameInput);
      await user.type(nameInput, 'Renamed');
      const urlInput = screen.getByLabelText(ru['models.baseUrl']);
      await user.clear(urlInput);
      await user.type(urlInput, 'http://127.0.0.1:8787/v1');
      // The key field stays empty: the saved key must not be touched.
      await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));

      await waitFor(() =>
        expect(api.patchModelProvider).toHaveBeenCalledWith('prov1', {
          name: 'Renamed',
          base_url: 'http://127.0.0.1:8787/v1',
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

  it('removes the saved key only after confirmation (api_key: null)', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider({ has_api_key: true, masked_api_key: 'sk-***last' }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await user.click(await screen.findByTestId('provider-row-prov1'));
    await screen.findByRole('dialog', { name: ru['models.providerEditor'] });

    await user.click(screen.getByLabelText(ru['models.deleteKey']));
    const dialog = await screen.findByRole('dialog', {
      name: ru['models.deleteKeyTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['models.confirmDelete'] }),
    );
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));

    await waitFor(() =>
      expect(api.patchModelProvider).toHaveBeenCalledWith('prov1', {
        api_key: null,
      }),
    );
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

      // Declared capabilities are shown read-only and honestly.
      await user.click(screen.getByRole('button', { name: 'Qwen' }));
      await screen.findByRole('dialog', { name: 'Qwen' });
      await user.click(screen.getByTestId('pm-model-tab-caps'));
      expect(
        await screen.findByText(ru['models.capabilitiesMissing']),
      ).toBeInTheDocument();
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
        makeProvider(),
        makeProvider({ id: 'prov2', name: 'Cloud', is_enabled: false }),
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

    await user.click(screen.getByTestId('pm-tab-models'));
    expect(await screen.findByTestId('model-row-cfg1')).toBeInTheDocument();
    expect(screen.getByTestId('pm-tab-models')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The default filter shows active models only: cfg2 is hidden.
    expect(screen.queryByTestId('model-row-cfg2')).not.toBeInTheDocument();

    await user.selectOptions(
      screen.getByLabelText(ru['models.filterStatus']),
      'all',
    );
    expect(await screen.findByTestId('model-row-cfg2')).toBeInTheDocument();
    expect(screen.getByTestId('config-state-cfg2')).toHaveTextContent(
      ru['models.stateProviderOff'],
    );
  });

  it('filters providers by search text and status', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([
        makeProvider(),
        makeProvider({ id: 'prov2', name: 'Cloud', is_enabled: false }),
      ]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(await screen.findByTestId('provider-row-prov1')).toBeInTheDocument();
    expect(screen.getByTestId('provider-row-prov2')).toBeInTheDocument();

    await user.type(screen.getByLabelText(ru['models.search']), 'Cloud');
    expect(screen.queryByTestId('provider-row-prov1')).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-row-prov2')).toBeInTheDocument();

    await user.clear(screen.getByLabelText(ru['models.search']));
    await user.selectOptions(
      screen.getByLabelText(ru['models.filterStatus']),
      'off',
    );
    expect(screen.queryByTestId('provider-row-prov1')).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-row-prov2')).toBeInTheDocument();
  });

  it('shows an empty state on the providers tab when no providers exist', async () => {
    const api = adminClient();
    renderAt('/settings?section=models', api);

    expect(
      await screen.findByText(ru['models.emptyProviders']),
    ).toBeInTheDocument();
  });

  it('shows the not-found state when the provider search matches nothing', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    expect(await screen.findByTestId('provider-row-prov1')).toBeInTheDocument();
    await user.type(screen.getByLabelText(ru['models.search']), 'zzz-no-match');
    expect(screen.getByText(ru['models.notFound'])).toBeInTheDocument();
  });

  it('runs a model test with the real provider and model ids', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
      listModelConfigs: vi.fn().mockResolvedValue([makeConfig()]),
      testModelProvider: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, latency_ms: 34, error_code: null }),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    await user.click(await screen.findByTestId('config-test-cfg1'));
    expect(api.testModelProvider).toHaveBeenCalledWith(
      'prov1',
      'qwen4-35b-a3b',
    );
    await waitFor(() =>
      expect(screen.getByTestId('config-state-cfg1')).toHaveTextContent(
        ru['models.stateChecked'],
      ),
    );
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
    expect(within(dialog).getByRole('link')).toHaveAttribute(
      'href',
      '/colleagues/col1',
    );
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
    await user.click(screen.getByLabelText(ru['models.isDefault']));
    await user.click(screen.getByRole('button', { name: ru['gateway.save'] }));
    await waitFor(() =>
      expect(api.patchModelConfig).toHaveBeenCalledWith('cfg1', {
        is_default: true,
      }),
    );
  });

  it('keeps model discovery disabled with an honest note', async () => {
    const api = adminClient({
      listModelProviders: vi.fn().mockResolvedValue([makeProvider()]),
    });
    const user = userEvent.setup();
    renderAt('/settings?section=models', api);

    await openModelsTab(user);
    expect(screen.getByTestId('pm-discover')).toBeDisabled();
    expect(screen.getByText(ru['models.discoverNote'])).toBeInTheDocument();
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
});
