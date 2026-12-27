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
  makeProject,
  makeProjectBudget,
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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The budget field: the label also covers the "?" hint button, so query by id. */
async function budgetInput(): Promise<HTMLInputElement> {
  await screen.findByText(ru['gateway.budget.limit']);
  return document.getElementById('pset-budget-limit') as HTMLInputElement;
}

function settingsClient(overrides: Record<string, unknown> = {}) {
  const project = makeProject({ id: 'p1', name: 'Alpha', role: 'owner', version: 7 });
  return makeApi({
    getProject: vi.fn().mockResolvedValue(project),
    getProjectBudget: vi.fn().mockResolvedValue(makeProjectBudget()),
    listProjectTokens: vi.fn().mockResolvedValue([]),
    getRepository: vi.fn().mockResolvedValue(null),
    ...overrides,
  });
}

describe('project management', () => {
  const project = makeProject({
    id: 'p1', role: 'owner', lead_id: 'p2',
    lead_candidates: [
      { id: 'p2', name: 'Lead', handle: 'lead', kind: 'internal', eligible: true },
      { id: 'p3', name: 'Expert', handle: 'advisor', kind: 'external', eligible: true },
      { id: 'p4', name: 'Peer', handle: 'peer', kind: 'human', eligible: true },
    ],
    management: {
      lead_id: 'p2', lead_version: 3, advisor_id: null, advisor_version: 0,
      policy_version: 7, mode: 'a1', effective_autonomy: 'a1',
      blockers: ['advisor_missing'], can_configure: true,
    },
  });

  it('saves versioned roles, excludes the lead and reloads the effective ceiling', async () => {
    const user = userEvent.setup();
    const getProject = vi.fn().mockResolvedValue(project);
    const saveManagement = vi.fn().mockImplementation(async () => {
      const current = { ...project.management!, advisor_id: 'p3', advisor_version: 1,
        mode: 'a3', effective_autonomy: 'a0', policy_version: 8, blockers: [] };
      getProject.mockResolvedValue({ ...project, management: current });
      return current;
    });
    renderAt('/projects/p1/settings', settingsClient({ getProject, saveManagement }));
    await user.click(await screen.findByRole('button', { name: ru['pset.group.rules'] }));
    const advisor = screen.getByRole('combobox', { name: ru['management.advisor'] });
    expect(within(advisor).queryByText(/@lead/)).toBeNull();
    expect(within(advisor).getByText(/@peer/)).toBeEnabled();
    await user.selectOptions(advisor, 'p3');
    await user.selectOptions(screen.getByRole('combobox', { name: ru['management.mode'] }), 'a3');
    await user.click(screen.getByRole('button', { name: ru['management.save'] }));
    expect(saveManagement).toHaveBeenCalledWith('p1', {
      advisor_id: 'p3', mode: 'a3', lead_version: 3, advisor_version: 0, policy_version: 7,
    });
    expect(await screen.findByText(/A0 ·/)).toBeVisible();
    expect(screen.getByRole('button', { name: ru['management.save'] })).toBeDisabled();
  });

  it('does not retry a stale change and removes editing after losing ownership', async () => {
    const user = userEvent.setup();
    const getProject = vi.fn().mockResolvedValue(project);
    const saveManagement = vi.fn().mockRejectedValue(new ApiError(409, 'stale_management_settings', ''));
    renderAt('/projects/p1/settings', settingsClient({ getProject, saveManagement }));
    await user.click(await screen.findByRole('button', { name: ru['pset.group.rules'] }));
    await user.selectOptions(screen.getByRole('combobox', { name: ru['management.advisor'] }), 'p4');
    await user.click(screen.getByRole('button', { name: ru['management.save'] }));
    expect(await screen.findByText(ru['management.conflict'])).toBeVisible();
    getProject.mockResolvedValue({ ...project, role: 'admin',
      management: { ...project.management, can_configure: false } });
    await user.click(screen.getByRole('button', { name: ru['management.reload'] }));
    expect(await screen.findByText(ru['management.title'])).toBeVisible();
    expect(screen.queryByRole('combobox', { name: ru['management.advisor'] })).toBeNull();
    expect(saveManagement).toHaveBeenCalledTimes(1);
  });
});

describe('project settings navigation and honest groups', () => {
  it('shows all seven groups and defaults to the read-only general group', async () => {
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });

    for (const key of [
      'pset.group.general',
      'pset.group.rules',
      'pset.group.security',
      'pset.group.budget',
      'pset.group.integrations',
      'pset.group.context',
      'pset.group.lifecycle',
    ]) {
      expect(
        screen.getByRole('button', { name: ru[key as keyof typeof ru] }),
      ).toBeInTheDocument();
    }
    // General parameters are honest values with an explanation, not dead
    // inputs (CR-16).
    expect(screen.getByText(ru['pset.generalNote'])).toBeInTheDocument();
    const nameLabel = screen.getByText(ru['pset.name']);
    const valueNode = nameLabel.parentElement?.querySelector('.setting-value');
    expect(valueNode).not.toBeNull();
    expect(valueNode).toHaveTextContent('Alpha');
    expect(screen.queryByLabelText(ru['pset.name'])).toBeNull();
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();
  });

  it('explains the working rules without fake switches', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['pset.group.rules'] }),
    );

    expect(screen.getByText(ru['pset.rulesIntro'])).toBeInTheDocument();
    expect(screen.getByText(ru['pset.rulesNote'])).toBeInTheDocument();
    // The formality hint is available through the round "?" control.
    const help = screen.getByRole('button', { name: ru['pset.rulesFormalityHelp'] });
    expect(help).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('links security management to the team section and stays honest', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['pset.group.security'] }),
    );

    expect(screen.getByText(ru['pset.securityIntro'])).toBeInTheDocument();
    expect(screen.getByText(ru['pset.securityNote'])).toBeInTheDocument();
    expect(
      screen
        .getByText(ru['pset.securityTeam'])
        .closest('.panel'),
    ).not.toBeNull();
  });
});

describe('project settings budget', () => {
  it('a pending budget save of the previous project writes nothing after the switch', async () => {
    const user = userEvent.setup();
    const p1 = makeProject({ id: 'p1', name: 'Альфа', role: 'owner' });
    const p2 = makeProject({ id: 'p2', name: 'Бета', role: 'owner' });
    const slowPut = deferred<ReturnType<typeof makeProjectBudget>>();
    const putProjectBudget = vi.fn().mockImplementation(() => slowPut.promise);
    const getProjectBudget = vi
      .fn()
      .mockImplementation((projectId: string) =>
        Promise.resolve(
          projectId === 'p1'
            ? makeProjectBudget()
            : makeProjectBudget({ limit_amount: '55.000000' }),
        ),
      );
    const getProject = vi
      .fn()
      .mockImplementation((projectId: string) =>
        Promise.resolve(projectId === 'p1' ? p1 : p2),
      );
    const client = settingsClient({
      getProject,
      getProjectBudget,
      putProjectBudget,
      listProjects: vi.fn().mockResolvedValue([p1, p2]),
    });

    renderAt('/projects/p1/settings', client);
    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(screen.getByRole('button', { name: ru['pset.group.budget'] }));

    // Сохранение бюджета p1 в полёте.
    const limitInput = await budgetInput();
    await user.clear(limitInput);
    await user.type(limitInput, '250');
    await user.click(screen.getByRole('button', { name: ru['pset.save'] }));
    expect(putProjectBudget).toHaveBeenCalledTimes(1);

    // Смена проекта, пока сохранение p1 не ответило.
    await user.click(await screen.findByRole('button', { name: 'Альфа' }));
    await user.click(screen.getByRole('button', { name: 'Бета' }));
    await user.click(
      await screen.findByRole('button', { name: ru['pset.group.budget'] }),
    );
    expect((await budgetInput()).value).toBe('55.000000');

    // Ответ p1 не применяет ничего в настройках p2 (CR-03): ни значения,
    // ни заметки об успешном сохранении.
    slowPut.resolve(makeProjectBudget({ limit_amount: '250.000000' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await budgetInput()).value).toBe('55.000000');
    expect(
      screen.queryByText(ru['gateway.budget.saved']),
    ).not.toBeInTheDocument();
    expect(putProjectBudget).toHaveBeenCalledTimes(1);
  }, 30000);

  it('saves only after the API responds and reverts on cancel', async () => {
    const user = userEvent.setup();
    let resolvePut: (value: ReturnType<typeof makeProjectBudget>) => void = () => undefined;
    const putProjectBudget = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePut = resolve;
        }),
    );
    renderAt(
      '/projects/p1/settings',
      settingsClient({
        putProjectBudget,
        getProject: vi.fn().mockResolvedValue(
          makeProject({ id: 'p1', name: 'Alpha', role: 'owner', version: 7 }),
        ),
      }),
    );

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(screen.getByRole('button', { name: ru['pset.group.budget'] }));

    const limitInput = await budgetInput();
    expect(limitInput.value).toBe('100.000000');
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();

    await user.clear(limitInput);
    await user.type(limitInput, '250');

    const save = screen.getByRole('button', { name: ru['pset.save'] });
    await user.click(save);
    expect(putProjectBudget).toHaveBeenCalledWith('p1', {
      limit_amount: 250,
      currency: 'USD',
    });

    // Success is shown only after the server response arrives.
    expect(screen.queryByText(ru['gateway.budget.saved'])).not.toBeInTheDocument();
    await waitFor(() => resolvePut(makeProjectBudget({ limit_amount: '250.000000' })));
    expect(await screen.findByText(ru['gateway.budget.saved'])).toBeInTheDocument();
    expect((await budgetInput()).value).toBe('250.000000');

    // Cancel reverts the field to the API value and disables the buttons.
    const revertInput = await budgetInput();
    await user.clear(revertInput);
    await user.type(revertInput, '999');
    await user.click(screen.getByRole('button', { name: ru['common.cancel'] }));
    expect((await budgetInput()).value).toBe('250.000000');
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();
  });

  it('invalid input keeps saving disabled', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(screen.getByRole('button', { name: ru['pset.group.budget'] }));

    const limitInput = await budgetInput();
    await user.clear(limitInput);
    await user.type(limitInput, '-5');
    expect(
      screen.getByRole('button', { name: ru['pset.save'] }),
    ).toBeDisabled();
    expect(screen.getByText(ru['pset.budgetLimitInvalid'])).toBeInTheDocument();
  });

  it('shows an honest denial when reading or writing is not permitted', async () => {
    const user = userEvent.setup();
    renderAt(
      '/projects/p1/settings',
      settingsClient({
        getProjectBudget: vi
          .fn()
          .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
        getProject: vi.fn().mockResolvedValue(
          makeProject({ id: 'p1', name: 'Alpha', role: 'viewer', version: 7 }),
        ),
      }),
    );

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(screen.getByRole('button', { name: ru['pset.group.budget'] }));

    expect(await screen.findByText(ru['pset.budgetLoadDenied'])).toBeInTheDocument();
  });

  it('names the owner as display_name (@handle) when participants are readable', async () => {
    renderAt('/projects/p1/settings', settingsClient());

    const ownerLabel = await screen.findByText(ru['pset.owner']);
    const ownerValue = ownerLabel.parentElement?.querySelector('.setting-value');
    await waitFor(() =>
      expect(ownerValue).toHaveTextContent('Owner (@owner)'),
    );
  });

  it('falls back to an honest short id when the participant list is denied', async () => {
    renderAt(
      '/projects/p1/settings',
      settingsClient({
        listParticipants: vi
          .fn()
          .mockRejectedValue(new ApiError(403, 'http_403', 'no')),
      }),
    );

    const ownerLabel = await screen.findByText(ru['pset.owner']);
    const ownerValue = ownerLabel.parentElement?.querySelector('.setting-value');
    await waitFor(() =>
      expect(ownerValue).toHaveTextContent(testParticipant.id.slice(0, 8)),
    );
  });
});

describe('project settings integrations and lifecycle', () => {
  it('mounts the repository binding and the harness tokens sections', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['pset.group.integrations'] }),
    );

    expect(
      await screen.findByRole('heading', { name: ru['repository.title'] }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: ru['tokens.title'] }),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['pset.integrationsNote'])).toBeInTheDocument();
  });

  it('archives the project after confirmation with the expected version', async () => {
    const user = userEvent.setup();
    const archiveProject = vi
      .fn()
      .mockResolvedValue(
        makeProject({ id: 'p1', name: 'Alpha', archived: true, status: 'archived', version: 8 }),
      );
    renderAt(
      '/projects/p1/settings',
      settingsClient({ archiveProject }),
    );

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['pset.group.lifecycle'] }),
    );

    await user.click(
      screen.getByRole('button', { name: ru['pset.archiveAction'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['pset.archiveTitle'],
    });
    expect(within(dialog).getByText(/Alpha/)).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: ru['pset.archiveConfirm'] }),
    );

    await waitFor(() =>
      expect(archiveProject).toHaveBeenCalledWith('p1', { expected_version: 7 }),
    );
    expect(
      (await screen.findAllByText(ru['pset.archiveDone'])).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(ru['pset.archivedNote'])).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: ru['pset.openCatalog'] }),
    ).toBeInTheDocument();
    // The archive action is gone once archived.
    expect(
      screen.queryByRole('button', { name: ru['pset.archiveAction'] }),
    ).not.toBeInTheDocument();
  });

  it('keeps the context group honest', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/settings', settingsClient());

    await screen.findByRole('heading', { name: ru['pset.title'] });
    await user.click(
      screen.getByRole('button', { name: ru['pset.group.context'] }),
    );
    expect(screen.getByText(ru['pset.contextNote'])).toBeInTheDocument();
    expect(testParticipant.id).toBeDefined();
  });
});
