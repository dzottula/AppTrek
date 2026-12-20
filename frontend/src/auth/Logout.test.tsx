import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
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
