import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError, apiClient, getCsrfToken } from '../api/client';
import type { MeResponse } from '../api/types';
import { App } from '../App';
import { AuthProvider, useAuth } from './AuthProvider';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, testMe, unauthorized } from '../test-utils';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  close = vi.fn();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener = vi.fn();
  removeEventListener = vi.fn();
}

function renderApp(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/projects']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

function Harness() {
  const { phase, logoutStatus, logout, refresh } = useAuth();
  return (
    <div>
      <span data-testid="phase">{phase}</span>
      <span data-testid="logout-status">{logoutStatus}</span>
      <button type="button" onClick={() => void refresh()}>
        refresh
      </button>
      <button type="button" onClick={() => void logout()}>
        logout
      </button>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.instances = [];
  vi.stubGlobal(
    'EventSource',
    FakeEventSource as unknown as typeof EventSource,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('honest logout', () => {
  it('confirms logout, drops the session and closes the event stream', async () => {
    const user = userEvent.setup();
    const logout = vi.fn().mockResolvedValue(undefined);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(testMe),
      logout,
    });
    renderApp(client);

    // The logout action lives in the profile menu that opens upwards.
    await user.click(
      await screen.findByRole('button', { name: ru['shell.profileMenu'] }),
    );
    await user.click(screen.getByRole('menuitem', { name: ru['auth.logout'] }));

    expect(
      await screen.findByRole('heading', { name: ru['auth.login.title'] }),
    ).toBeInTheDocument();
    expect(logout).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    expect(
      FakeEventSource.instances.some(
        (source) => source.close.mock.calls.length > 0,
      ),
    ).toBe(true);
  });

  it('reports an unconfirmed logout and lets the user retry', async () => {
    const user = userEvent.setup();
    const logout = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
      .mockResolvedValueOnce(undefined);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(testMe),
      logout,
    });
    renderApp(client);

    await user.click(
      await screen.findByRole('button', { name: ru['shell.profileMenu'] }),
    );
    await user.click(screen.getByRole('menuitem', { name: ru['auth.logout'] }));

    expect(
      await screen.findByText(ru['auth.logout.unconfirmed']),
    ).toBeInTheDocument();
    expect(logout).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole('button', { name: ru['auth.logout.retry'] }),
    );

    await waitFor(() =>
      expect(
        screen.queryByText(ru['auth.logout.unconfirmed']),
      ).not.toBeInTheDocument(),
    );
    expect(logout).toHaveBeenCalledTimes(2);
  });

  it('does not let a late getMe revive the session after logout', async () => {
    const user = userEvent.setup();
    let resolveMe!: (me: MeResponse) => void;
    const pendingMe = new Promise<MeResponse>((resolve) => {
      resolveMe = resolve;
    });
    const getMe = vi
      .fn()
      .mockRejectedValueOnce(unauthorized())
      .mockReturnValueOnce(pendingMe);
    const client = makeApi({
      getMe,
      logout: vi.fn().mockResolvedValue(undefined),
    });
    render(
      <AuthProvider client={client}>
        <Harness />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('phase')).toHaveTextContent('unauthenticated'),
    );
    await user.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole('button', { name: 'logout' }));
    await waitFor(() =>
      expect(screen.getByTestId('logout-status')).toHaveTextContent(
        'confirmed',
      ),
    );

    await act(async () => {
      resolveMe(testMe);
      await pendingMe;
    });

    expect(screen.getByTestId('phase')).toHaveTextContent('unauthenticated');
  });
});

it('clears protected UI when the server rejects an existing session', async () => {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValueOnce(testMe)
      .mockRejectedValue(new ApiError(401, 'http_401', 'authentication required')),
  });
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('expired');
  expect(screen.getByTestId('phase')).toHaveTextContent('unauthenticated');
});

it('treats a missing session at logout as already ended', async () => {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValue(testMe),
    logout: vi.fn().mockRejectedValue(new ApiError(401, 'http_401', 'authentication required')),
  });
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  await userEvent.click(screen.getByText('logout'));
  await screen.findByText('confirmed');
});

it.each([403, 500, 0])('keeps the session after a failed check (%i)', async (status) => {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValueOnce(testMe)
      .mockRejectedValue(new ApiError(status, 'failure', 'unavailable')),
  });
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(client.getMe).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('phase')).toHaveTextContent('authenticated');
});

it('drops CSRF and the authenticated view on a protected request rejected by AppTrek', async () => {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValue({ ...testMe, csrf_token: 'fixture-csrf' }),
  });
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
    Response.json({ detail: 'authentication required' }, { status: 401 }),
  ));
  await act(async () => {
    await expect(apiClient.listProjects()).rejects.toMatchObject({ status: 401 });
  });
  expect(getCsrfToken()).toBeNull();
  expect(screen.getByTestId('phase')).toHaveTextContent('unauthenticated');
  expect(screen.getByTestId('logout-status')).toHaveTextContent('expired');
});

it('retains the re-login prompt if reloaded during session expiry', async () => {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValueOnce(testMe).mockRejectedValue(unauthorized()),
  });
  const first = render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('expired');
  first.unmount();
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('expired');
  expect(screen.getByTestId('phase')).toHaveTextContent('unauthenticated');
});


it.each([true, false])('retries logout only for the original session (same=%s)', async (same) => {
  const user = userEvent.setup();
  const logout = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    .mockImplementationOnce(async () => { expect(getCsrfToken()).toBe('fresh'); });
  const client = makeApi({
    logout,
    getMe: vi.fn().mockResolvedValueOnce({ ...testMe, session_id: 'original', csrf_token: 'old' })
      .mockResolvedValue({ ...testMe, session_id: same ? 'original' : 'new', csrf_token: 'fresh' }),
  });
  render(<AuthProvider client={client}><Harness /></AuthProvider>);
  await screen.findByText('authenticated');
  await user.click(screen.getByText('logout'));
  await screen.findByText('unconfirmed');
  expect(getCsrfToken()).toBeNull();
  await user.click(screen.getByText('logout'));
  expect(logout).toHaveBeenCalledTimes(same ? 2 : 1);
  expect(getCsrfToken()).toBeNull();
  expect(screen.getByTestId('logout-status')).toHaveTextContent(same ? /^confirmed$/ : /^unconfirmed$/);
});
