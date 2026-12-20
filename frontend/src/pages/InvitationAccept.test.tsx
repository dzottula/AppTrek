import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  testMe,
  testParticipant,
  unauthorized,
} from '../test-utils';

function renderInvitation(
  client: ReturnType<typeof makeApi>,
  path = '/invitations/accept?id=inv1',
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

function guestThenSession() {
  return vi
    .fn()
    .mockRejectedValueOnce(unauthorized())
    .mockResolvedValue(testMe);
}

async function fillNewAccount(email = 'new@example.com') {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(ru['invite.token']), 'inv-token');
  await user.type(screen.getByLabelText(ru['invite.email']), email);
  await user.type(
    screen.getByLabelText(ru['invite.displayName']),
    'New Person',
  );
  const handleInput = screen.getByLabelText(ru['invite.handle']);
  await user.clear(handleInput);
  await user.type(handleInput, 'newperson');
  await user.type(
    screen.getByLabelText(ru['invite.password'], { exact: false }),
    'new person long password',
  );
  return user;
}

beforeEach(() => {
  localStorage.clear();
});

describe('invitation acceptance', () => {
  it('accepts an invitation and creates a new account', async () => {
    const acceptInvitation = vi.fn().mockResolvedValue({
      participant: testParticipant,
      csrf_token: 'csrf-test',
      role: 'member',
      deprecated: false,
    });
    const client = makeApi({
      getMe: guestThenSession(),
      acceptInvitation,
    });
    renderInvitation(client);

    const user = await fillNewAccount();
    await user.click(
      screen.getByRole('button', { name: ru['invite.submit'] }),
    );

    await waitFor(() =>
      expect(acceptInvitation).toHaveBeenCalledWith('inv1', {
        email: 'new@example.com',
        password: 'new person long password',
        token: 'inv-token',
        display_name: 'New Person',
        handle: 'newperson',
      }),
    );
    expect(await screen.findByText(ru['invite.joined'])).toBeInTheDocument();
  }, 15000);

  it('accepts an invitation for an existing account with only a password', async () => {
    const acceptInvitation = vi.fn().mockResolvedValue({
      participant: testParticipant,
      csrf_token: 'csrf-test',
      role: 'member',
      deprecated: false,
    });
    const client = makeApi({
      getMe: guestThenSession(),
      acceptInvitation,
    });
    renderInvitation(client);

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(ru['invite.token']), 'inv-token');
    await user.type(screen.getByLabelText(ru['invite.email']), 'owner@example.com');
    await user.click(
      screen.getByLabelText(ru['invite.existingToggle']),
    );
    expect(
      screen.queryByLabelText(ru['invite.displayName']),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText(ru['invite.handle'])).not.toBeInTheDocument();
    await user.type(
      screen.getByLabelText(ru['invite.password'], { exact: false }),
      'existing long password',
    );
    await user.click(
      screen.getByRole('button', { name: ru['invite.submit'] }),
    );

    await waitFor(() =>
      expect(acceptInvitation).toHaveBeenCalledWith('inv1', {
        email: 'owner@example.com',
        password: 'existing long password',
        token: 'inv-token',
      }),
    );
    expect(await screen.findByText(ru['invite.joined'])).toBeInTheDocument();
  });

  it('renders the existing-account toggle in one row with its label', async () => {
    renderInvitation(makeApi({ getMe: vi.fn().mockRejectedValue(unauthorized()) }));

    await screen.findByLabelText(ru['invite.token']);
    const checkbox = screen.getByLabelText(ru['invite.existingToggle']);
    expect(checkbox).toBeInstanceOf(HTMLInputElement);
    expect(checkbox).toHaveAttribute('type', 'checkbox');
    const row = checkbox.closest('label');
    expect(row).not.toBeNull();
    expect(row).toHaveClass('checkbox-field');
    expect(row?.querySelector('span')).toHaveTextContent(
      ru['invite.existingToggle'],
    );
  });

  it('completes the TOTP challenge and signs the participant in', async () => {
    const acceptInvitation = vi.fn().mockResolvedValue({
      totp_required: true,
      challenge_id: 'challenge-1',
    });
    const acceptInvitationTotp = vi.fn().mockResolvedValue({
      participant: testParticipant,
      csrf_token: 'csrf-test',
      role: 'member',
      deprecated: false,
    });
    const client = makeApi({
      getMe: guestThenSession(),
      acceptInvitation,
      acceptInvitationTotp,
    });
    renderInvitation(client);

    const user = await fillNewAccount();
    await user.click(
      screen.getByRole('button', { name: ru['invite.submit'] }),
    );

    expect(
      await screen.findByRole('heading', { name: ru['auth.totp.title'] }),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText(ru['auth.totp.code']), '123456');
    await user.click(
      screen.getByRole('button', { name: ru['auth.totp.submit'] }),
    );

    await waitFor(() =>
      expect(acceptInvitationTotp).toHaveBeenCalledWith('inv1', {
        challenge_id: 'challenge-1',
        code: '123456',
        token: 'inv-token',
      }),
    );
    expect(await screen.findByText(ru['invite.joined'])).toBeInTheDocument();
  });

  it('shows an explicit invalid-link state without an invitation id', async () => {
    renderInvitation(makeApi(), '/invitations/accept');

    expect(
      await screen.findByText(ru['invite.invalidLink']),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(ru['invite.token'])).not.toBeInTheDocument();
  });

  it.each([
    {
      label: 'expired',
      status: 400,
      detail: 'invitation expired',
      text: ru['invite.error.expired'],
    },
    {
      label: 'revoked',
      status: 400,
      detail: 'invitation revoked',
      text: ru['invite.error.revoked'],
    },
    {
      label: 'already accepted',
      status: 409,
      detail: 'invitation already accepted',
      text: ru['invite.error.alreadyAccepted'],
    },
    {
      label: 'email mismatch',
      status: 403,
      detail: 'invitation email does not match',
      text: ru['invite.error.emailMismatch'],
    },
    {
      label: 'handle taken',
      status: 409,
      detail: 'handle already taken',
      text: ru['invite.error.handleTaken'],
    },
    {
      label: 'password mismatch',
      status: 400,
      detail: 'password does not match existing account',
      text: ru['invite.error.passwordMismatch'],
    },
  ])(
    'reports $label instead of a fake success',
    async ({ status, detail, text }) => {
      const client = makeApi({
        getMe: vi.fn().mockRejectedValue(unauthorized()),
        acceptInvitation: vi
          .fn()
          .mockRejectedValue(new ApiError(status, `http_${status}`, detail)),
      });
      renderInvitation(client);

      const user = await fillNewAccount();
      await user.click(
        screen.getByRole('button', { name: ru['invite.submit'] }),
      );

      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByText(ru['invite.joined'])).not.toBeInTheDocument();
      expect(
        screen.getByRole('heading', { name: ru['invite.title'] }),
      ).toBeInTheDocument();
    },
  );
});
