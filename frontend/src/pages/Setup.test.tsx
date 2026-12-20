import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, testParticipant, unauthorized } from '../test-utils';

function renderSetup(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/setup']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

function guestApi(overrides: Parameters<typeof makeApi>[0] = {}) {
  return makeApi({
    getMe: vi.fn().mockRejectedValue(unauthorized()),
    ...overrides,
  });
}

async function fillAccount(
  email = 'alice@example.org',
  password = 'password123',
  displayName = 'Alice T',
) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(ru['auth.email']), email);
  await user.type(
    screen.getByLabelText(ru['auth.password'], { exact: false }),
    password,
  );
  await user.type(
    screen.getByLabelText(ru['auth.setup.displayName']),
    displayName,
  );
  return user;
}

beforeEach(() => {
  localStorage.clear();
});

describe('owner setup', () => {
  it('authenticates bootstrap without a setup token when the field is empty', async () => {
    const bootstrap = vi.fn().mockResolvedValue(testParticipant);
    renderSetup(guestApi({ bootstrap }));

    const user = await fillAccount();
    await user.click(screen.getByRole('button', { name: ru['auth.setup.submit'] }));

    await waitFor(() =>
      expect(bootstrap).toHaveBeenCalledWith(
        {
          email: 'alice@example.org',
          password: 'password123',
          handle: 'alice',
          display_name: 'Alice T',
        },
        undefined,
      ),
    );
  });

  it('sends the setup token in the bootstrap header when filled', async () => {
    const bootstrap = vi.fn().mockResolvedValue(testParticipant);
    renderSetup(guestApi({ bootstrap }));

    const user = await fillAccount();
    await user.type(
      screen.getByLabelText(ru['auth.setup.setupToken'], { exact: false }),
      's3cret-token',
    );
    await user.click(screen.getByRole('button', { name: ru['auth.setup.submit'] }));

    await waitFor(() =>
      expect(bootstrap).toHaveBeenCalledWith(expect.any(Object), 's3cret-token'),
    );
    const stored = Array.from(
      { length: localStorage.length },
      (_, index) => {
        const key = localStorage.key(index) ?? '';
        return `${key}=${localStorage.getItem(key) ?? ''}`;
      },
    ).join(' ');
    expect(stored).not.toContain('s3cret-token');
  });

  it('shows an honest message for a rejected setup token', async () => {
    const bootstrap = vi
      .fn()
      .mockRejectedValue(new ApiError(403, 'http_403', 'bootstrap restricted'));
    renderSetup(guestApi({ bootstrap }));

    const user = await fillAccount();
    await user.click(screen.getByRole('button', { name: ru['auth.setup.submit'] }));

    expect(
      await screen.findByText(ru['auth.setup.tokenInvalid']),
    ).toBeInTheDocument();
  });

  it('navigates into the application on success', async () => {
    const bootstrap = vi.fn().mockResolvedValue(testParticipant);
    renderSetup(guestApi({ bootstrap }));

    const user = await fillAccount();
    await user.click(screen.getByRole('button', { name: ru['auth.setup.submit'] }));

    expect(
      await screen.findByRole('heading', { name: ru['auth.login.title'] }),
    ).toBeInTheDocument();
  });

  it('derives the handle from the email but stops after a manual edit', async () => {
    renderSetup(guestApi());
    const user = userEvent.setup();
    const email = await screen.findByLabelText(ru['auth.email']);
    const handle = screen.getByLabelText(ru['auth.setup.handle'], {
      exact: false,
    }) as HTMLInputElement;

    await user.type(email, 'd.z+test@example.org');
    expect(handle.value).toBe('d.z-test');

    await user.clear(handle);
    await user.type(handle, 'chosen');
    await user.clear(email);
    await user.type(email, 'other@example.org');
    expect(handle.value).toBe('chosen');
  });

  it('requires at least eight password characters and says so', async () => {
    renderSetup(guestApi());
    const password = (await screen.findByLabelText(ru['auth.password'], {
      exact: false,
    })) as HTMLInputElement;

    expect(password.minLength).toBe(8);
    expect(screen.getByText(ru['auth.setup.passwordHint'])).toBeInTheDocument();
  });
});
