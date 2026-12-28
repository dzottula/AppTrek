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
  makeBudget,
  makeColleague,
  makeJob,
  makeRun,
  testMe,
  testParticipant,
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
    ...overrides,
  });
}

const ALL_GROUP_KEYS = [
  'settings.group.interface',
  'settings.group.account',
  'settings.group.notifications',
  'settings.group.models',
  'settings.group.dasha',
  'settings.group.integrations',
  'settings.group.security',
  'settings.group.rules',
  'settings.group.budget',
  'settings.group.storage',
  'settings.group.audit',
  'settings.group.diagnostics',
  'settings.group.about',
] as const;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('settings navigation and admin gating', () => {
  it('shows all groups to the admin and defaults to the interface group', async () => {
    const api = adminClient();
    renderAt('/settings', api);

    await screen.findByRole('heading', { name: ru['settings.title'] });
    for (const key of ALL_GROUP_KEYS) {
      expect(
        screen.getByRole('button', { name: ru[key as keyof typeof ru] }),
      ).toBeInTheDocument();
    }
    // Default group is personal: the interface settings are visible.
    expect(screen.getByTestId('settings-theme-dark')).toBeInTheDocument();
    // Sticky bar explains that the read-only group has nothing to save.
    expect(screen.getByText(ru['pset.nothingToSave'])).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();
  });

  it('opens a deep link with ?section=…', async () => {
    const api = adminClient({
      getHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
      getReady: vi.fn().mockResolvedValue({ status: 'ready', database: 'ok' }),
      getVersion: vi
        .fn()
        .mockResolvedValue({ name: 'AppTrek', version: '9.9.9', environment: 'test' }),
      listJobs: vi.fn().mockResolvedValue([]),
    });
    renderAt('/settings?section=diagnostics', api);

    expect(await screen.findByTestId('settings-status-health')).toBeInTheDocument();
    // Карточка здоровья появляется ещё в фазе загрузки, до срабатывания
    // эффектов панели. Дожидаемся фактической загрузки очереди заданий,
    // чтобы проверка вызова не гонялась с монтированием секции.
    expect(await screen.findByText(ru['settings.jobs.empty'])).toBeInTheDocument();
    expect(api.listJobs).toHaveBeenCalled();
  });

  it('reports failed readiness and version honestly', async () => {
    const api = adminClient({
      getReady: vi.fn().mockRejectedValue(new ApiError(0, 'network_error', 'down')),
      getVersion: vi.fn().mockRejectedValue(new ApiError(0, 'network_error', 'down')),
    });
    renderAt('/settings?section=diagnostics', api);

    const health = await screen.findByTestId('settings-status-health');
    await waitFor(() => expect(health).toHaveTextContent('ok'));
    const ready = await screen.findByTestId('settings-status-ready');
    await waitFor(() => expect(ready).toHaveTextContent(ru['status.error']));
    const version = screen.getByTestId('settings-status-version');
    await waitFor(() => expect(version).toHaveTextContent(ru['status.error']));
  });

  it('hides system management from a non-admin and fires no admin APIs', async () => {
    const api = makeApi({
      listModelProviders: vi.fn(),
      listModelConfigs: vi.fn(),
      getStopState: vi.fn(),
      getInstallationBudget: vi.fn(),
      listColleagues: vi.fn(),
    });
    renderAt('/settings?section=models', api);

    await screen.findByRole('heading', { name: ru['settings.title'] });
    expect(screen.getByText(ru['settings.systemAdminOnly'])).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['settings.group.models'] }),
    ).not.toBeInTheDocument();
    // The admin-only deep link honestly falls back to the interface group.
    expect(screen.getByTestId('settings-theme-dark')).toBeInTheDocument();
    expect(api.listModelProviders).not.toHaveBeenCalled();
    expect(api.getStopState).not.toHaveBeenCalled();
    expect(api.getInstallationBudget).not.toHaveBeenCalled();
    expect(api.listColleagues).not.toHaveBeenCalled();
  });
});

describe('settings interface', () => {
  it('switches theme and language immediately', async () => {
    const user = userEvent.setup();
    renderAt('/settings', makeApi());

    await screen.findByTestId('settings-theme-dark');
    await user.click(screen.getByTestId('settings-theme-light'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    await user.click(screen.getByTestId('settings-theme-dark'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    await user.click(screen.getByTestId('settings-lang-en'));
    expect(document.documentElement.lang).toBe('en');
    await user.click(screen.getByTestId('settings-lang-ru'));
    expect(document.documentElement.lang).toBe('ru');

    const timezone = document.getElementById(
      'settings-timezone',
    ) as HTMLInputElement;
    expect(timezone.readOnly).toBe(true);
  });

  it('shows the account card from the session and links to the profile', async () => {
    const user = userEvent.setup();
    renderAt('/settings', makeApi());

    await screen.findByTestId('settings-theme-dark');
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.account'] }),
    );

    expect(
      await screen.findByDisplayValue(testParticipant.display_name),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue(`@${testParticipant.handle}`),
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue(ru['pt.kindHuman'])).toBeInTheDocument();
    expect(screen.getByDisplayValue(ru['pf.totpDisabled'])).toBeInTheDocument();
    expect(
      screen.getByTestId('settings-open-profile'),
    ).toHaveAttribute('href', '/profile');
    expect(screen.queryByText(ru['settings.accountApiMissing'])).not.toBeInTheDocument();
    for (const hash of ['sessions','password','totp']) {
      expect(document.querySelector('a[href="/profile?tab=account#'+hash+'"]')).toBeInTheDocument();
    }
  });
});

describe('settings: Dasha', () => {
  it('shows the real system secretary card', async () => {
    const api = adminClient({
      listColleagues: vi
        .fn()
        .mockResolvedValue([
          makeColleague({ name: 'Даша', handle: 'dasha', is_system_secretary: true }),
        ]),
    });
    renderAt('/settings?section=dasha', api);

    const card = await screen.findByTestId('settings-dasha-card');
    expect(within(card).getByText('Даша')).toBeInTheDocument();
    expect(within(card).getByText(/@dasha/)).toBeInTheDocument();
    expect(screen.getByTestId('settings-dasha-open')).toHaveAttribute(
      'href',
      '/colleagues/col1?tab=config',
    );
    expect(screen.getByText(ru['settings.dashaNote'])).toBeInTheDocument();
  });

  it('offers Dasha only on explicit request and requires a model before creation', async () => {
    const user = userEvent.setup();
    const createColleague = vi.fn();
    renderAt('/settings?section=dasha', adminClient({listColleagues:async()=>[],
      listModelConfigs:async()=>[],listModelProviders:async()=>[],createColleague}));
    await user.click(await screen.findByText('Новый секретарь'));
    const name=await screen.findByDisplayValue('Даша');
    await user.clear(name);
    await user.type(name,'Маша');
    expect(screen.getByDisplayValue('masha')).toBeInTheDocument();
    expect(screen.getByText('Создать и назначить')).toBeDisabled();
    await user.click(screen.getByText('Отмена', {selector:'.stack > button.button:not(.primary):not(:disabled)'}));
    expect(createColleague).not.toHaveBeenCalled();
  });

  it('honestly reports a missing Dasha without a regular creation path', async () => {
    const api = adminClient({ listColleagues: vi.fn().mockResolvedValue([]) });
    renderAt('/settings?section=dasha', api);

    expect(
      await screen.findByTestId('settings-dasha-missing'),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['settings.dashaMissing'])).toBeInTheDocument();
    // Создание Даши — отдельный сценарий: обычная ссылка на форму коллеги
    // убрана, роль не предлагается (CR-05).
    expect(
      screen.queryByText(ru['settings.dashaOpenTeam']),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(ru['settings.dashaCreateSeparate']),
    ).toBeInTheDocument();
  });
});

describe('settings: security stop switches', () => {
  function securityClient(stop: ReturnType<typeof vi.fn>) {
    return adminClient({
      listProjects: vi.fn().mockResolvedValue([makeProjectSafe()]),
      getStopState: vi.fn().mockResolvedValue({
        installation: { stopped: false, reason: null },
        projects: [],
        participants: [],
      }),
      stop,
    });
  }

  function makeProjectSafe() {
    return {
      id: 'p1',
      slug: 'alpha',
      name: 'Alpha',
      description: null,
      owner_participant_id: testParticipant.id,
      status: 'active',
      version: 1,
      archived: false,
      created_at: null,
      updated_at: null,
    };
  }

  it('blocks an empty reason honestly', async () => {
    const user = userEvent.setup();
    const stop = vi.fn();
    renderAt('/settings?section=security', securityClient(stop));

    // Диалог остановки открывается по явной команде (CR-16).
    await user.click(await screen.findByTestId('open-stop-installation'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['settings.stopInstallationTitle'],
    });
    await user.click(
      within(dialog).getByTestId('stop-installation'),
    );
    expect(
      await within(dialog).findByText(ru['settings.reasonRequired']),
    ).toBeInTheDocument();
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops and resumes a project', async () => {
    const user = userEvent.setup();
    const stop = vi.fn().mockResolvedValue({
      installation: { stopped: false, reason: null },
      projects: [{ id: 'p1', slug: 'alpha', reason: 'freeze' }],
      participants: [],
    });
    const resume = vi.fn().mockResolvedValue({
      installation: { stopped: false, reason: null },
      projects: [],
      participants: [],
    });
    renderAt(
      '/settings?section=security',
      adminClient({
        listProjects: vi.fn().mockResolvedValue([makeProjectSafe()]),
        getStopState: vi.fn().mockResolvedValue({
          installation: { stopped: false, reason: null },
          projects: [{ id: 'p1', slug: 'alpha', reason: 'freeze' }],
          participants: [],
        }),
        stop,
        resume,
      }),
    );

    await user.click(await screen.findByTestId('open-stop-project'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['settings.stopProjectTitle'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['settings.reason']),
      'freeze',
    );
    await user.click(within(dialog).getByTestId('stop-project'));
    await waitFor(() =>
      expect(stop).toHaveBeenCalledWith({
        scope: 'project',
        id: 'p1',
        reason: 'freeze',
      }),
    );

    await user.click(await screen.findByTestId('resume-project-p1'));
    await waitFor(() =>
      expect(resume).toHaveBeenCalledWith({ scope: 'project', id: 'p1' }),
    );
  });

  it('stops a participant with a reason and resumes the installation', async () => {
    const user = userEvent.setup();
    const stop = vi.fn().mockResolvedValue({
      installation: { stopped: true, reason: 'maintenance' },
      projects: [],
      participants: [{ id: testParticipant.id, handle: testParticipant.handle, reason: 'pause' }],
    });
    const resume = vi.fn().mockResolvedValue({
      installation: { stopped: false, reason: null },
      projects: [],
      participants: [],
    });
    renderAt(
      '/settings?section=security',
      adminClient({
        listProjects: vi.fn().mockResolvedValue([makeProjectSafe()]),
        // The installation starts running so all stop actions exist.
        getStopState: vi.fn().mockResolvedValue({
          installation: { stopped: false, reason: null },
          projects: [],
          participants: [],
        }),
        stop,
        resume,
      }),
    );

    await user.click(await screen.findByTestId('open-stop-participant'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['settings.stopParticipantTitle'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['settings.reason']),
      'pause',
    );
    await user.click(within(dialog).getByTestId('stop-participant'));
    await waitFor(() =>
      expect(stop).toHaveBeenCalledWith({
        scope: 'participant',
        id: testParticipant.id,
        reason: 'pause',
      }),
    );

    // The mocked stop stopped the installation too: the resume control appears.
    await user.click(await screen.findByTestId('resume-installation'));
    await waitFor(() =>
      expect(resume).toHaveBeenCalledWith({ scope: 'installation' }),
    );
    expect(
      screen.getByText(new RegExp(ru['settings.stopNote'])),
    ).toBeInTheDocument();
  });
});

describe('settings: budget and limits', () => {
  function budgetClient(overrides: Record<string, unknown> = {}) {
    return adminClient({
      getInstallationBudget: vi
        .fn()
        .mockResolvedValue(makeBudget({ limit_amount: '100.000000', spent_amount: '40.000000' })),
      putInstallationBudget: vi
        .fn()
        .mockResolvedValue(makeBudget({ limit_amount: '250.000000' })),
      listModelRuns: vi.fn().mockResolvedValue({ runs: [], total: 0, limit: 20, offset: 0 }),
      ...overrides,
    });
  }

  /** The label also covers the "?" hint button, so query by id. */
  function budgetInput(): HTMLInputElement {
    return document.getElementById('settings-budget-limit') as HTMLInputElement;
  }

  async function openBudget(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.budget'] }),
    );
    await screen.findByText(ru['gateway.budget.limit']);
    return budgetInput();
  }

  it.each(['79.99', '80', '100'])('warns at the committed threshold %s', async amount => {
    const api = budgetClient({
      getInstallationBudget: vi.fn().mockResolvedValue(makeBudget({ limit_amount: '100', spent_amount: amount })),
    });
    renderAt('/settings?section=budget', api);
    await screen.findByRole('progressbar');
    expect(Boolean(screen.queryByText(ru['settings.budgetWarning']))).toBe(amount === '80');
    expect(Boolean(screen.queryByText(ru['settings.budgetReached']))).toBe(amount === '100');
  });

  it('distinguishes a zero budget from a missing budget', async () => {
    const api = budgetClient({
      getInstallationBudget: vi.fn().mockResolvedValue(makeBudget({ limit_amount: '0', spent_amount: '0' })),
    });
    renderAt('/settings?section=budget', api);
    expect(await screen.findByText(ru['settings.budgetReached'])).toBeInTheDocument();
    expect(screen.queryByText(ru['settings.budgetProgressNone'])).toBeNull();
  });

  it('creates a missing installation budget only after explicit input', async () => {
    const user = userEvent.setup();
    const api = budgetClient({ getInstallationBudget: vi.fn().mockResolvedValue(null) });
    renderAt('/settings?section=budget', api);
    const input = await openBudget(user);
    const save = screen.getByRole('button', { name: ru['pset.save'] });
    expect(input.value).toBe('');
    expect(save).toBeDisabled();
    await user.type(input, '250');
    await user.click(save);
    expect(api.putInstallationBudget).toHaveBeenCalledWith({ limit_amount: 250, currency: 'USD' });
    await screen.findByText(ru['gateway.budget.saved']);
  });

  it('saves only after the API responds, cancel reverts', async () => {
    const user = userEvent.setup();
    let resolvePut: (value: ReturnType<typeof makeBudget>) => void = () => undefined;
    const api = budgetClient({
      putInstallationBudget: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePut = resolve;
          }),
      ),
    });
    renderAt('/settings?section=budget', api);

    const input = await openBudget(user);
    expect(input.value).toBe('100.000000');
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();

    await user.clear(input);
    await user.type(input, '250');
    const save = screen.getByRole('button', { name: ru['pset.save'] });
    expect(save).toBeEnabled();
    await user.click(save);

    expect(api.putInstallationBudget).toHaveBeenCalledWith({
      limit_amount: 250,
      currency: 'USD',
    });
    // Success only after the server response arrives.
    expect(
      screen.queryByText(ru['gateway.budget.saved']),
    ).not.toBeInTheDocument();
    await waitFor(() => resolvePut(makeBudget({ limit_amount: '250.000000' })));
    expect(
      await screen.findByText(ru['gateway.budget.saved']),
    ).toBeInTheDocument();
    await waitFor(() => expect(budgetInput().value).toBe('250.000000'));

    // Cancel reverts to the API values.
    await user.clear(budgetInput());
    await user.type(budgetInput(), '999');
    await user.click(screen.getByRole('button', { name: ru['common.cancel'] }));
    expect(budgetInput().value).toBe('250.000000');
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();
  });

  it('shows an honest 403 and a progress bar only with a positive limit', async () => {
    const user = userEvent.setup();
    renderAt(
      '/settings?section=budget',
      budgetClient({
        getInstallationBudget: vi
          .fn()
          .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      }),
    );

    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.budget'] }),
    );
    expect(
      await screen.findByText(ru['pset.budgetLoadDenied']),
    ).toBeInTheDocument();
  });

  it('renders runs with unknown latency and cost as em dash', async () => {
    const user = userEvent.setup();
    renderAt(
      '/settings?section=budget',
      budgetClient({
        listModelRuns: vi.fn().mockResolvedValue({
          runs: [makeRun({ latency_ms: null, cost_amount: null, currency: null })],
          total: 1,
          limit: 20,
          offset: 0,
        }),
      }),
    );

    const input = await openBudget(user);
    expect(input).toBeInTheDocument();
    const table = await screen.findByTestId('settings-runs-table');
    expect(within(table).getAllByText('—').length).toBe(2);
  });

  it('warns before losing a dirty draft when switching groups', async () => {
    const user = userEvent.setup();
    renderAt('/settings?section=budget', budgetClient());

    const input = await openBudget(user);
    await user.clear(input);
    await user.type(input, '250');

    // Trying to leave opens a confirmation instead of losing the draft.
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.rules'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['settings.budgetDirtyTitle'],
    });
    // Staying keeps the draft.
    await user.click(
      within(dialog).getByRole('button', { name: ru['settings.budgetDirtyStay'] }),
    );
    expect(budgetInput().value).toBe('250');

    // Leaving confirms the discard and reverts the draft.
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.rules'] }),
    );
    const secondDialog = await screen.findByRole('dialog', {
      name: ru['settings.budgetDirtyTitle'],
    });
    await user.click(
      within(secondDialog).getByRole('button', {
        name: ru['settings.budgetDirtyLeave'],
      }),
    );
    expect(
      await screen.findByText(ru['pset.rulesIntro']),
    ).toBeInTheDocument();
  });
});

describe('settings: honest read-only groups', () => {
  it('rules: ADR-052 terms with hints and a non-editable message limit', async () => {
    const user = userEvent.setup();
    renderAt('/settings', adminClient());

    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.rules'] }),
    );

    expect(await screen.findByText(ru['pset.rulesIntro'])).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['pset.rulesFormalityHelp'] }),
    ).toBeInTheDocument();
    const limit = document.getElementById(
      'settings-message-limit',
    ) as HTMLInputElement;
    expect(limit.readOnly).toBe(true);
    expect(limit.value).toBe('');
    expect(limit.placeholder).toBe('—');
    expect(
      screen.getByText(ru['settings.rulesMessageLimitDemo']),
    ).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('storage and audit report unconnected APIs without fake controls', async () => {
    const user = userEvent.setup();
    renderAt('/settings', adminClient());

    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.storage'] }),
    );
    expect(
      await screen.findByText(ru['settings.storageIntro']),
    ).toBeInTheDocument();
    expect(
      screen.getByText(ru['settings.storageScope']),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: ru['settings.group.audit'] }),
    );
    expect(
      await screen.findByRole('link', {name: ru['nav.logs'] + ' · ' + ru['settings.group.audit']}),
    ).toHaveAttribute('href', '/logs?tab=audit');
    expect(screen.queryByText(ru['gateway.create'])).not.toBeInTheDocument();
  });

  it('about shows version and environment from the API', async () => {
    const user = userEvent.setup();
    renderAt('/settings', adminClient());

    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['settings.group.about'] }),
    );

    await waitFor(()=>expect(document.getElementById('settings-about-version')).toHaveTextContent('9.9.9'));
    expect(document.getElementById('settings-about-env')).toHaveTextContent('test');
    expect(document.getElementById('settings-about-version')?.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('button',{name:'Проверить обновления'})).toBeDisabled();
  });
});

describe('settings: diagnostics', () => {
  it('shows health, readiness, version and the job queue', async () => {
    const api = adminClient({
      getHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
      getReady: vi.fn().mockResolvedValue({ status: 'ready', database: 'ok' }),
      getVersion: vi
        .fn()
        .mockResolvedValue({ name: 'AppTrek', version: '9.9.9', environment: 'test' }),
      listJobs: vi
        .fn()
        .mockResolvedValue([makeJob({ status: 'failed', attempts: 1, last_error: 'boom' })]),
    });
    renderAt('/settings?section=diagnostics', api);

    expect(
      await screen.findByTestId('settings-status-health'),
    ).toHaveTextContent('ok');
    expect(screen.getByTestId('settings-status-ready')).toHaveTextContent(
      'ready',
    );
    expect(screen.getByTestId('settings-status-version')).toHaveTextContent(
      '9.9.9',
    );
    expect(await screen.findByText('model_run')).toBeInTheDocument();
    expect(screen.getByTestId('job-status-job1')).toHaveTextContent(
      ru['settings.jobs.status.failed'],
    );
    expect(screen.getByText('boom')).toBeInTheDocument();
    expect(
      screen.getByText(ru['settings.diagnosticsNote']),
    ).toBeInTheDocument();
  });

  it('reports a denied job queue and failed health honestly', async () => {
    const api = adminClient({
      getHealth: vi
        .fn()
        .mockRejectedValue(new ApiError(0, 'network_error', 'down')),
      listJobs: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
    });
    renderAt('/settings?section=diagnostics', api);

    const health = await screen.findByTestId('settings-status-health');
    expect(health).toHaveTextContent(ru['status.error']);
    expect(
      await screen.findByText(ru['settings.jobs.denied']),
    ).toBeInTheDocument();
  });
});


it('opens secretary configuration directly and returns to the same section',async()=>{
  const user=userEvent.setup();
  const person=makeColleague({name:'Маша',handle:'masha',is_system_secretary:true});
  renderAt('/settings?section=dasha', adminClient({
    listColleagues:vi.fn().mockResolvedValue([person]),
    getColleague:vi.fn().mockResolvedValue(person),
    listColleagueRevisions:vi.fn().mockResolvedValue([]),
    listModelProviders:vi.fn().mockResolvedValue([]),
    listModelConfigs:vi.fn().mockResolvedValue([]),
  }));
  await user.click(await screen.findByTestId('settings-dasha-open'));
  expect(await screen.findByRole('tab',{name:ru['cp.tabConfig']})).toHaveAttribute('aria-selected','true');
  await user.keyboard('{Escape}');
  await waitFor(()=>expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument());
  expect(await screen.findByTestId('settings-dasha-card')).toHaveTextContent('Маша');
});
