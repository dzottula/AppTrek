import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import type { ProjectToken } from '../api/types';
import { AuthProvider } from '../auth/AuthProvider';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ru } from '../i18n/ru';
import { ThemeProvider } from '../theme/ThemeProvider';
import { makeApi, makeToken, testMe } from '../test-utils';
import { HarnessTokens } from './HarnessTokens';

const RAW_TOKEN = 'ap_TESTTOKENissued0000000000000000';

const active = makeToken({ id: 'tok1', name: 'ci-runner' });
const nightly = makeToken({
  id: 'tok2',
  name: 'nightly',
  scopes: ['review:request'],
});
const revoked = makeToken({
  id: 'tok3',
  name: 'old-runner',
  revoked_at: '2026-01-02T00:00:00+00:00',
});
const expired = makeToken({
  id: 'tok4',
  name: 'stale-runner',
  expires_at: '2020-01-02T00:00:00+00:00',
  last_used_at: '2020-01-01T00:00:00+00:00',
});

function forbidden(action: string): ApiError {
  return new ApiError(
    403,
    'insufficient_role',
    `only a project owner or administrator may ${action}`,
  );
}

function sessionWith(
  memberships: { scope_kind: string; scope_id: string | null; role: string }[],
) {
  return { ...testMe, memberships };
}

function renderTokens(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <AuthProvider client={client}>
        <HarnessTokens projectId="p1" />
      </AuthProvider>
    </I18nProvider>,
  );
}

function rowNamed(name: string): HTMLElement {
  const row = screen.getByRole('cell', { name }).closest('tr');
  if (!row) {
    throw new Error(`row "${name}" not found`);
  }
  return row;
}

async function issueToken(
  user: ReturnType<typeof userEvent.setup>,
  name = 'release-bot',
) {
  await screen.findByRole('button', { name: ru['tokens.issue'] });
  await user.type(screen.getByLabelText(ru['tokens.name']), name);
  await user.click(
    screen.getByRole('checkbox', { name: ru['tokens.scope.assignmentRead'] }),
  );
  await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));
}

describe('HarnessTokens on the project page', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('mounts the executor access section in project settings integrations', async () => {
    const user = userEvent.setup();
    const listProjectTokens = vi.fn().mockResolvedValue([active]);
    const client = makeApi({
      listProjectTokens,
      getProjectBudget: vi.fn().mockResolvedValue(null),
    });
    render(
      <I18nProvider>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/projects/p1/settings']}>
            <App client={client} />
          </MemoryRouter>
        </ThemeProvider>
      </I18nProvider>,
    );
    // The default settings group is not integrations; switch to it.
    const integrationsNav = await screen.findByRole('button', {
      name: ru['pset.group.integrations'],
    });
    await user.click(integrationsNav);

    expect(
      await screen.findByRole('heading', { name: ru['tokens.title'] }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(listProjectTokens).toHaveBeenCalledWith('p1'),
    );
    expect(screen.getByText('ci-runner')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['tokens.issue'] }),
    ).toBeInTheDocument();
  });
});

describe('HarnessTokens access', () => {
  it.each([
    ['member', [{ scope_kind: 'project', scope_id: 'p1', role: 'member' }]],
    ['viewer', [{ scope_kind: 'project', scope_id: 'p1', role: 'viewer' }]],
    [
      'instance admin without a project role',
      [{ scope_kind: 'instance', scope_id: null, role: 'admin' }],
    ],
    [
      'admin of another project',
      [{ scope_kind: 'project', scope_id: 'p2', role: 'admin' }],
    ],
  ])('keeps token management away from a %s', async (_label, memberships) => {
    const listProjectTokens = vi.fn().mockResolvedValue([active]);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWith(memberships)),
      listProjectTokens,
    });
    renderTokens(client);

    expect(await screen.findByText(ru['tokens.adminOnly'])).toBeInTheDocument();
    expect(screen.getByText(ru['tokens.title'])).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['tokens.issue'] }),
    ).not.toBeInTheDocument();
    expect(listProjectTokens).not.toHaveBeenCalled();
  });

  it.each(['owner', 'admin'])(
    'lets a project %s manage tokens',
    async (role) => {
      const listProjectTokens = vi.fn().mockResolvedValue([active]);
      const client = makeApi({
        getMe: vi.fn().mockResolvedValue(
          sessionWith([{ scope_kind: 'project', scope_id: 'p1', role }]),
        ),
        listProjectTokens,
      });
      renderTokens(client);

      expect(await screen.findByText('ci-runner')).toBeInTheDocument();
      expect(listProjectTokens).toHaveBeenCalledWith('p1');
      expect(
        screen.getByRole('button', { name: ru['tokens.issue'] }),
      ).toBeInTheDocument();
      expect(screen.queryByText(ru['tokens.adminOnly'])).not.toBeInTheDocument();
    },
  );
});

describe('HarnessTokens list', () => {
  it('shows the loading state until the list arrives', async () => {
    let resolve!: (tokens: ProjectToken[]) => void;
    const listProjectTokens = vi.fn(
      () =>
        new Promise<ProjectToken[]>((done) => {
          resolve = done;
        }),
    );
    renderTokens(makeApi({ listProjectTokens }));

    // Состояние загрузки внутри панели; свёрнутый summary показывает его же.
    expect(
      await screen.findByText(ru['tokens.loading'], { selector: '.empty' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await waitFor(() => expect(listProjectTokens).toHaveBeenCalled());
    await act(async () => {
      resolve([active]);
    });

    expect(await screen.findByText('ci-runner')).toBeInTheDocument();
  });

  it('shows the empty state when the project has no tokens', async () => {
    renderTokens(makeApi());

    expect(await screen.findByText(ru['tokens.empty'])).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('renders the tokens table inside the scrollable wrapper', async () => {
    renderTokens(
      makeApi({ listProjectTokens: vi.fn().mockResolvedValue([active]) }),
    );

    const table = await screen.findByRole('table');
    expect(table.parentElement).toHaveClass('token-table-wrap');
  });

  it('lists tokens with scope badges and offers revoke only for active ones', async () => {
    const client = makeApi({
      listProjectTokens: vi.fn().mockResolvedValue([active, revoked, expired]),
    });
    renderTokens(client);

    const tables = await screen.findAllByRole('table');
    const table = tables[0];
    const history=screen.getByText(/История токенов/);
    expect(history.closest('details')).not.toHaveAttribute('open');
    await userEvent.click(history);
    expect(history.closest('details')).toHaveAttribute('open');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => header.textContent),
    ).toEqual([
      ru['tokens.colName'],
      ru['tokens.scopes'],
      ru['tokens.colExpires'],
      ru['tokens.colLastUsed'],
      ru['tokens.colStatus'],
      ru['tokens.colActions'],
    ]);

    const activeRow = rowNamed('ci-runner');
    expect(
      within(activeRow).getByText(ru['tokens.scope.assignmentRead']),
    ).toBeInTheDocument();
    expect(
      within(activeRow).getByText(ru['tokens.scope.submissionWrite']),
    ).toBeInTheDocument();
    expect(
      within(activeRow).getByText(ru['tokens.lastUsedNever']),
    ).toBeInTheDocument();
    expect(
      within(activeRow).getByText(ru['tokens.status.active']),
    ).toBeInTheDocument();
    expect(
      within(activeRow).getByRole('button', { name: ru['tokens.revoke'] }),
    ).toBeInTheDocument();

    const revokedRow = rowNamed('old-runner');
    expect(
      within(revokedRow).getByText(ru['tokens.status.revoked']),
    ).toBeInTheDocument();
    expect(within(revokedRow).queryByRole('button')).not.toBeInTheDocument();

    const expiredRow = rowNamed('stale-runner');
    expect(
      within(expiredRow).getByText(ru['tokens.status.expired']),
    ).toBeInTheDocument();
    expect(
      within(expiredRow).queryByText(ru['tokens.lastUsedNever']),
    ).not.toBeInTheDocument();
    expect(within(expiredRow).queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows a load error with a retry instead of an empty list', async () => {
    const user = userEvent.setup();
    const listProjectTokens = vi
      .fn()
      .mockRejectedValueOnce(forbidden('list tokens'))
      .mockResolvedValueOnce([active]);
    renderTokens(makeApi({ listProjectTokens }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.insufficient_role'],
    );
    expect(screen.queryByText(ru['tokens.empty'])).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['common.retry'] }));

    expect(await screen.findByText('ci-runner')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('HarnessTokens issue form', () => {
  it('blocks issuing without a name', async () => {
    const user = userEvent.setup();
    const createProjectToken = vi.fn();
    renderTokens(makeApi({ createProjectToken }));

    await screen.findByRole('button', { name: ru['tokens.issue'] });
    await user.click(
      screen.getByRole('checkbox', { name: ru['tokens.scope.assignmentRead'] }),
    );
    await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));

    expect(await screen.findByText(ru['tokens.nameRequired'])).toBeInTheDocument();
    expect(createProjectToken).not.toHaveBeenCalled();
  });

  it('blocks issuing on the client when no scope is selected', async () => {
    const user = userEvent.setup();
    const createProjectToken = vi.fn();
    renderTokens(makeApi({ createProjectToken }));

    await screen.findByRole('button', { name: ru['tokens.issue'] });
    await user.type(screen.getByLabelText(ru['tokens.name']), 'ci');
    await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));

    expect(
      await screen.findByText(ru['tokens.scopesRequired']),
    ).toBeInTheDocument();
    expect(createProjectToken).not.toHaveBeenCalled();
  });

  it.each(['0', '31', '2.5'])(
    'blocks issuing with a lifetime of %s days',
    async (value) => {
      const user = userEvent.setup();
      const createProjectToken = vi.fn();
      renderTokens(makeApi({ createProjectToken }));

      await screen.findByRole('button', { name: ru['tokens.issue'] });
      expect(screen.getByLabelText(ru['tokens.days'])).toHaveValue(30);
      await user.type(screen.getByLabelText(ru['tokens.name']), 'ci');
      await user.click(
        screen.getByRole('checkbox', {
          name: ru['tokens.scope.assignmentRead'],
        }),
      );
      const days = screen.getByLabelText(ru['tokens.days']);
      await user.clear(days);
      await user.type(days, value);
      await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));

      expect(await screen.findByText(ru['tokens.daysInvalid'])).toBeInTheDocument();
      expect(createProjectToken).not.toHaveBeenCalled();
    },
  );

  it('shows a 403 from the server as text when issuing fails', async () => {
    const user = userEvent.setup();
    const createProjectToken = vi
      .fn()
      .mockRejectedValue(forbidden('issue tokens'));
    renderTokens(makeApi({ createProjectToken }));

    await issueToken(user);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.insufficient_role'],
    );
    expect(screen.queryByText(RAW_TOKEN)).not.toBeInTheDocument();
    expect(screen.queryByText('release-bot')).not.toBeInTheDocument();
  });

  it('shows an unknown server reason with its detail', async () => {
    const user = userEvent.setup();
    const createProjectToken = vi
      .fn()
      .mockRejectedValue(
        new ApiError(422, 'invalid_scopes', 'unknown harness scopes: admin'),
      );
    renderTokens(makeApi({ createProjectToken }));

    await issueToken(user);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'invalid_scopes: unknown harness scopes: admin',
    );
  });

  it('shows the raw token once after issuing and removes it when closed', async () => {
    const user = userEvent.setup();
    const created = makeToken({
      id: 'tok9',
      name: 'release-bot',
      scopes: ['review:request'],
    });
    const createProjectToken = vi
      .fn()
      .mockResolvedValue({ token: created, raw_token: RAW_TOKEN });
    renderTokens(
      makeApi({
        createProjectToken,
        listProjectTokens: vi.fn().mockResolvedValue([active]),
      }),
    );

    await screen.findByText('ci-runner');
    await user.type(screen.getByLabelText(ru['tokens.name']), 'release-bot');
    await user.click(
      screen.getByRole('checkbox', { name: ru['tokens.scope.reviewRequest'] }),
    );
    const days = screen.getByLabelText(ru['tokens.days']);
    await user.clear(days);
    await user.type(days, '7');
    await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));

    await waitFor(() =>
      expect(createProjectToken).toHaveBeenCalledWith('p1', {
        name: 'release-bot',
        scopes: ['review:request'],
        expires_in_days: 7,
      }),
    );

    expect(await screen.findByText(RAW_TOKEN)).toBeInTheDocument();
    expect(screen.getByText(ru['tokens.revealTitle'])).toBeInTheDocument();
    const row = rowNamed('release-bot');
    expect(
      within(row).getByText(ru['tokens.status.active']),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('table')).queryByText(RAW_TOKEN),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText(ru['tokens.name'])).toHaveValue('');

    await user.click(screen.getByRole('button', { name: ru['common.close'] }));

    expect(screen.queryByText(RAW_TOKEN)).not.toBeInTheDocument();
    expect(screen.queryByText(ru['tokens.revealTitle'])).not.toBeInTheDocument();
    expect(rowNamed('release-bot')).toBeInTheDocument();
    expect(rowNamed('ci-runner')).toBeInTheDocument();
  });

  it('drops the raw token on refresh and keeps the issued token in the list', async () => {
    const user = userEvent.setup();
    const created = makeToken({ id: 'tok9', name: 'release-bot' });
    const createProjectToken = vi
      .fn()
      .mockResolvedValue({ token: created, raw_token: RAW_TOKEN });
    const listProjectTokens = vi
      .fn()
      .mockResolvedValueOnce([active])
      .mockResolvedValueOnce([active, created]);
    renderTokens(makeApi({ createProjectToken, listProjectTokens }));

    await screen.findByText('ci-runner');
    await issueToken(user);
    expect(await screen.findByText(RAW_TOKEN)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['common.refresh'] }));

    await waitFor(() =>
      expect(screen.queryByText(RAW_TOKEN)).not.toBeInTheDocument(),
    );
    expect(listProjectTokens).toHaveBeenCalledTimes(2);
    expect(rowNamed('release-bot')).toBeInTheDocument();
    expect(rowNamed('ci-runner')).toBeInTheDocument();
  });

  it('copies the raw token to the clipboard', async () => {
    const user = userEvent.setup();
    const createProjectToken = vi
      .fn()
      .mockResolvedValue({ token: makeToken(), raw_token: RAW_TOKEN });
    renderTokens(makeApi({ createProjectToken }));

    await issueToken(user);
    await user.click(screen.getByRole('button', { name: ru['tokens.copy'] }));

    expect(await screen.findByText(ru['tokens.copied'])).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe(RAW_TOKEN);
  });

  it('selects the raw token when the clipboard is unavailable', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    const createProjectToken = vi
      .fn()
      .mockResolvedValue({ token: makeToken(), raw_token: RAW_TOKEN });
    renderTokens(makeApi({ createProjectToken }));

    await issueToken(user);
    await user.click(screen.getByRole('button', { name: ru['tokens.copy'] }));

    expect(await screen.findByText(ru['tokens.copyFailed'])).toBeInTheDocument();
    expect(screen.queryByText(ru['tokens.copied'])).not.toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe(RAW_TOKEN);
  });
});

describe('HarnessTokens revoke', () => {
  it('revokes a token after confirmation and updates the row in place', async () => {
    const user = userEvent.setup();
    const listProjectTokens = vi.fn().mockResolvedValue([active, nightly]);
    const revokedNow = { ...active, revoked_at: '2026-06-01T00:00:00+00:00' };
    const revokeProjectToken = vi.fn().mockResolvedValue(revokedNow);
    renderTokens(makeApi({ listProjectTokens, revokeProjectToken }));

    await screen.findByRole('table');
    await user.click(
      within(rowNamed('ci-runner')).getByRole('button', {
        name: ru['tokens.revoke'],
      }),
    );

    const row = rowNamed('ci-runner');
    expect(
      within(row).getByText(
        ru['tokens.revokeConfirm'].replace('{name}', 'ci-runner'),
      ),
    ).toBeInTheDocument();
    expect(revokeProjectToken).not.toHaveBeenCalled();

    await user.click(
      within(row).getByRole('button', {
        name: ru['tokens.revokeConfirmYes'],
      }),
    );

    await waitFor(() =>
      expect(
        within(rowNamed('ci-runner')).getByText(ru['tokens.status.revoked']),
      ).toBeInTheDocument(),
    );
    expect(revokeProjectToken).toHaveBeenCalledWith('p1', 'tok1');
    expect(
      within(rowNamed('ci-runner')).queryByRole('button'),
    ).not.toBeInTheDocument();
    expect(
      within(rowNamed('nightly')).getByRole('button', {
        name: ru['tokens.revoke'],
      }),
    ).toBeInTheDocument();
    expect(listProjectTokens).toHaveBeenCalledTimes(1);
  });

  it('cancels revocation without calling the server', async () => {
    const user = userEvent.setup();
    const revokeProjectToken = vi.fn();
    renderTokens(
      makeApi({
        listProjectTokens: vi.fn().mockResolvedValue([active]),
        revokeProjectToken,
      }),
    );

    await user.click(
      within(await screen.findByRole('table')).getByRole('button', {
        name: ru['tokens.revoke'],
      }),
    );
    await user.click(screen.getByRole('button', { name: ru['common.cancel'] }));

    expect(revokeProjectToken).not.toHaveBeenCalled();
    const row = rowNamed('ci-runner');
    expect(
      within(row).getByText(ru['tokens.status.active']),
    ).toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: ru['tokens.revoke'] }),
    ).toBeInTheDocument();
  });

  it('shows a 403 text when revoking is denied and keeps the token active', async () => {
    const user = userEvent.setup();
    const revokeProjectToken = vi
      .fn()
      .mockRejectedValue(forbidden('revoke tokens'));
    renderTokens(
      makeApi({
        listProjectTokens: vi.fn().mockResolvedValue([active]),
        revokeProjectToken,
      }),
    );

    await user.click(
      within(await screen.findByRole('table')).getByRole('button', {
        name: ru['tokens.revoke'],
      }),
    );
    await user.click(
      screen.getByRole('button', { name: ru['tokens.revokeConfirmYes'] }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.insufficient_role'],
    );
    expect(revokeProjectToken).toHaveBeenCalledWith('p1', 'tok1');
    const row = rowNamed('ci-runner');
    expect(
      within(row).getByText(ru['tokens.status.active']),
    ).toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: ru['tokens.revoke'] }),
    ).toBeInTheDocument();
  });
});

it('explains and isolates the project lead grant', async () => {
  const user = userEvent.setup();
  renderTokens(makeApi({ tokenOptions: vi.fn().mockResolvedValue({ assignments: [], documents: [] }) }));
  await user.click(await screen.findByLabelText(ru['tokens.scope.lead']));
  expect(screen.getByText(ru['tokens.leadNotice'])).toBeInTheDocument();
  expect(screen.getByLabelText(ru['tokens.scope.coordination'])).toBeDisabled();
  expect(screen.getByLabelText(ru['tokens.scope.assignmentClaim'])).toBeDisabled();
  expect(screen.getByLabelText(ru['tokens.assignment'])).toBeDisabled();
});

it('keeps project coordination separate from assignment credentials', async () => {
  const user = userEvent.setup();
  renderTokens(makeApi({ tokenOptions: vi.fn().mockResolvedValue({ assignments: [], documents: [] }) }));
  await user.click(await screen.findByLabelText(ru['tokens.scope.coordination']));
  expect(screen.getByLabelText(ru['tokens.assignment'])).toBeDisabled();
  expect(screen.getByLabelText(ru['tokens.scope.assignmentClaim'])).toBeDisabled();
  await user.click(screen.getByLabelText(ru['tokens.scope.coordination']));
  await user.click(screen.getByLabelText(ru['tokens.scope.assignmentClaim']));
  expect(screen.getByLabelText(ru['tokens.scope.coordination'])).toBeDisabled();
});

it('pins only the selected document revision to one assignment', async () => {
  const user = userEvent.setup();
  const client = makeApi({
    tokenOptions: vi.fn().mockResolvedValue({
      repository: { owner: 'team', name: 'pilot', base_branch: 'main', fingerprint: 'b'.repeat(64) },
      assignments: [{ id: 'a1', number: 42, title: 'Update docs' }],
      documents: [{ id: 'rev5', key: 'guide', number: 5, sha256: 'abc123456789' }],
    }),
    createProjectToken: vi.fn().mockResolvedValue({ token: active, raw_token: RAW_TOKEN }),
  });
  renderTokens(client);
  await user.selectOptions(await screen.findByLabelText(ru['tokens.assignment']), 'a1');
  await user.type(screen.getByLabelText(ru['tokens.name']), 'task-only');
  await user.click(screen.getByLabelText(ru['tokens.scope.assignmentRead']));
  await user.click(screen.getByLabelText(/team\/pilot/));
  await user.click(screen.getByLabelText(/guide · v5/));
  await user.click(screen.getByRole('button', { name: ru['tokens.issue'] }));
  expect(client.createProjectToken).toHaveBeenCalledWith('p1', expect.objectContaining({
    assignment_id: 'a1', document_revision_ids: ['rev5'], repository_fingerprint: 'b'.repeat(64),
  }));
});


it('opens issuance explicitly and previews each separate template',async()=>{
  const user=userEvent.setup();
  renderTokens(makeApi({tokenOptions:vi.fn().mockResolvedValue({assignments:[],documents:[]})}));
  const toggle=await screen.findByText(ru['tokens.issueTitle']);
  expect(toggle.closest('details')).not.toHaveAttribute('open');
  await user.click(toggle);
  const preset=screen.getByLabelText('Шаблон прав');
  for(const [id,n] of [['worker',5],['review',1],['coordination',1],['lead',1],['custom',0]] as const){
    await user.selectOptions(preset,id);
    expect(screen.getAllByRole('checkbox').filter(e=>(e as HTMLInputElement).checked)).toHaveLength(n);
  }
});
