import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, testMe, unauthorized } from '../test-utils';

function renderGuest(client = makeApi({ getMe: () => Promise.reject(unauthorized()) })) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/login']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

describe('login', () => {
  it('renders the login form', async () => {
    renderGuest();

    expect(
      await screen.findByRole('heading', { name: ru['auth.login.title'] }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(ru['auth.email'])).toBeInTheDocument();
    expect(screen.getByLabelText(ru['auth.password'])).toBeInTheDocument();
  });

  it('shows the same generic error for invalid credentials', async () => {
    const user = userEvent.setup();
    renderGuest(
      makeApi({
        getMe: () => Promise.reject(unauthorized()),
        login: () =>
          Promise.reject(new ApiError(401, 'http_401', 'invalid credentials')),
      }),
    );

    await user.type(await screen.findByLabelText(ru['auth.email']), 'user@example.com');
    await user.type(screen.getByLabelText(ru['auth.password']), 'wrong-password');
    await user.click(screen.getByRole('button', { name: ru['auth.signIn'] }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ru['auth.invalidCredentials']);
    expect(alert).not.toHaveTextContent('user@example.com');
  });

  it('completes a two-step TOTP login', async () => {
    const user = userEvent.setup();
    const loginTotp = vi.fn().mockResolvedValue({
      totp_required: false,
      csrf_token: 'csrf-test',
      participant: {
        id: '11111111-1111-1111-1111-111111111111',
        handle: 'owner',
        kind: 'human',
        display_name: 'Owner',
        archived: false,
      },
    });
    const client = makeApi({
      getMe: vi.fn().mockRejectedValueOnce(unauthorized()).mockResolvedValue(testMe),
      login: vi.fn().mockResolvedValue({
        totp_required: true,
        challenge_id: 'challenge-1',
      }),
      loginTotp,
      listProjects: vi.fn().mockResolvedValue([]),
    });

    renderGuest(client);

    await user.type(await screen.findByLabelText(ru['auth.email']), 'user@example.com');
    await user.type(screen.getByLabelText(ru['auth.password']), 'secret-password');
    await user.click(screen.getByRole('button', { name: ru['auth.signIn'] }));

    expect(
      await screen.findByRole('heading', { name: ru['auth.totp.title'] }),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['auth.totp.hint'])).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru['auth.totp.backupLink'] }));
    expect(screen.getByText(ru['auth.totp.backupHint'])).toBeInTheDocument();

    await user.type(screen.getByLabelText(ru['auth.totp.code']), '123456');
    await user.click(screen.getByRole('button', { name: ru['auth.totp.submit'] }));

    expect(loginTotp).toHaveBeenCalledWith({
      challenge_id: 'challenge-1',
      code: '123456',
    });
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: ru['projects.title'], level: 1 }),
      ).toBeInTheDocument(),
    );
  });
});
