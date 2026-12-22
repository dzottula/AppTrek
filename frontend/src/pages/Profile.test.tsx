import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { en } from '../i18n/en';
import { makeApi, makeProject, testMe, testParticipant } from '../test-utils';
import type { MeResponse } from '../api/types';

const SECRET = 'JBSWY3DPEHPK3PXP';

function renderProfile(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/profile']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

function profileClient(
  session: MeResponse = testMe,
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    getMe: vi.fn().mockResolvedValue(session),
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

function dumpStorage(): string {
  return `${JSON.stringify(localStorage)} ${JSON.stringify(sessionStorage)}`;
}

describe('profile page', () => {
  it('shows session data with a membership link to the project', async () => {
    renderProfile(profileClient());

    expect(
      await screen.findByRole('heading', { name: ru['pf.title'], level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Owner').length).toBeGreaterThan(0);
    expect(screen.getByText('@owner')).toBeInTheDocument();
    expect(screen.getByText(testParticipant.id)).toBeInTheDocument();
    // Проект резолвится по доступному списку проектов.
    const link = await screen.findByRole('link', { name: 'Alpha' });
    expect(link).toHaveAttribute('href', '/projects/p1/overview');
    expect(screen.getByText(ru['team.roleOwner'])).toBeInTheDocument();
  });

  it('switches theme and language from the interface tab', async () => {
    const user = userEvent.setup();
    renderProfile(profileClient());

    await screen.findByRole('heading', { name: ru['pf.title'], level: 1 });
    await user.click(
      await screen.findByRole('button', { name: ru['pf.themeLight'] }),
    );
    await waitFor(() =>
      expect(document.documentElement.getAttribute('data-theme')).toBe('light'),
    );
    // Часовой пояс и уведомления — честные состояния (пока интерфейс на RU).
    expect(screen.getByText(ru['pf.timezoneNote'])).toBeInTheDocument();
    expect(screen.getByText(ru['pf.notificationsMissing'])).toBeInTheDocument();

    // Переключение языка интерфейса.
    await user.click(screen.getByRole('button', { name: 'English (EN)' }));
    await waitFor(() =>
      expect(document.documentElement.getAttribute('lang')).toBe('en'),
    );
    expect(screen.getByText('Time zone')).toBeInTheDocument();
    expect(screen.getByText(en['pf.notificationsMissing'])).toBeInTheDocument();
  });

  it('enrolls into 2FA: shows the secret and codes, verifies, refreshes and hides the secret', async () => {
    const user = userEvent.setup();
    const totpEnable = vi.fn().mockResolvedValue({
      secret: SECRET,
      provisioning_uri: `otpauth://totp/AppTrek:owner?secret=${SECRET}`,
      backup_codes: ['ABCD-1234', 'EFGH-5678'],
    });
    const totpVerify = vi
      .fn()
      .mockRejectedValueOnce(new Error('bad code'))
      .mockResolvedValue({ totp_enabled: true });
    const getMe = vi
      .fn()
      .mockResolvedValueOnce(testMe)
      .mockResolvedValue({ ...testMe, totp_enabled: true });
    renderProfile(
      profileClient(testMe, { totpEnable, totpVerify, getMe }),
    );

    // 2FA живёт на вкладке «Учётная запись».
    await user.click(
      await screen.findByRole('tab', { name: ru['pf.tabAccount'] }),
    );
    await user.click(
      await screen.findByRole('button', { name: ru['pf.totpEnable'] }),
    );

    // Секрет, URI и резервные коды показываются один раз.
    expect(await screen.findByTestId('totp-secret')).toHaveTextContent(SECRET);
    expect(screen.getByTestId('totp-uri')).toHaveTextContent('otpauth://');
    expect(screen.getAllByTestId('totp-backup-code')).toHaveLength(2);
    expect(screen.getAllByText(ru['pf.totpCodesWarning']).length).toBeGreaterThan(0);

    // Неверный код: честная ошибка, форма с секретом остаётся.
    await user.type(screen.getByLabelText(ru['pf.totpCode']), '000000');
    await user.click(
      screen.getByRole('button', { name: ru['pf.totpVerify'] }),
    );
    expect(await screen.findByText(ru['pf.totpVerifyFailed'])).toBeInTheDocument();
    expect(screen.getByTestId('totp-secret')).toHaveTextContent(SECRET);

    // Верификация успешна: refresh, секрет и коды исчезают из DOM и хранилищ.
    const codeInput = screen.getByLabelText(ru['pf.totpCode']);
    await user.clear(codeInput);
    await user.type(codeInput, '123456');
    await user.click(
      screen.getByRole('button', { name: ru['pf.totpVerify'] }),
    );

    expect(await screen.findByText(ru['pf.totpSuccess'])).toBeInTheDocument();
    await waitFor(() => expect(totpVerify).toHaveBeenCalledWith('123456'));
    await waitFor(() =>
      expect(screen.queryByTestId('totp-secret')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('totp-uri')).not.toBeInTheDocument();
    expect(screen.queryByTestId('totp-backup-code')).not.toBeInTheDocument();
    expect(screen.getByText(ru['pf.totpEnabled'])).toBeInTheDocument();
    // Секрет не попадает в localStorage/sessionStorage.
    expect(dumpStorage()).not.toContain(SECRET);
  });

  it('disables 2FA with password confirmation and refreshes the session', async () => {
    const user = userEvent.setup();
    const totpDisable = vi
      .fn()
      .mockRejectedValueOnce(new Error('wrong password'))
      .mockResolvedValue({ totp_enabled: false });
    const session = { ...testMe, totp_enabled: true };
    const getMe = vi.fn().mockResolvedValue(session);
    renderProfile(profileClient(session, { totpDisable, getMe }));

    await screen.findByRole('heading', { name: ru['pf.title'], level: 1 });
    await user.click(
      await screen.findByRole('tab', { name: ru['pf.tabAccount'] }),
    );
    expect(await screen.findByText(ru['pf.totpEnabled'])).toBeInTheDocument();
    await user.click(
      await screen.findByRole('button', { name: ru['pf.totpDisableConfirm'] }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: ru['pf.totpDisableTitle'],
    });
    // Неверный пароль: ошибка честно, диалог остаётся.
    await user.type(
      within(dialog).getByLabelText(ru['pf.totpDisablePassword']),
      'wrong',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['pf.totpDisableConfirm'] }),
    );
    expect(await screen.findAllByRole('alert').then((alerts) => alerts[0])).toHaveTextContent(
      'wrong password',
    );
    expect(totpDisable).toHaveBeenCalledWith('wrong');

    // Верный пароль: отключение подтверждено сервером, сессия обновлена.
    const password = within(dialog).getByLabelText(ru['pf.totpDisablePassword']);
    await user.clear(password);
    await user.type(password, 'correct horse');
    await user.click(
      within(dialog).getByRole('button', { name: ru['pf.totpDisableConfirm'] }),
    );
    expect(await screen.findByText(ru['pf.totpDisabledDone'])).toBeInTheDocument();
    await waitFor(() => expect(totpDisable).toHaveBeenCalledWith('correct horse'));
    await waitFor(() => expect(getMe.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('changes the password and offers revocation only for other sessions', async () => {
    const user = userEvent.setup();
    const row = { created_at: '2026-01-01', last_seen_at: '2026-01-02', expires_at: '2026-01-08' };
    const api = profileClient(testMe, {
      listSessions: vi.fn().mockResolvedValue({ sessions: [
        { ...row, current: true, id: 'this' }, { ...row, current: false, id: 'other' },
      ] }),
    });
    renderProfile(api);

    await screen.findByRole('heading', { name: ru['pf.title'], level: 1 });
    await user.click(
      await screen.findByRole('tab', { name: ru['pf.tabAccount'] }),
    );
    expect(screen.getByText(ru['pf.passwordChange'])).toBeInTheDocument();
    expect(screen.getByText(ru['pf.sessions'])).toBeInTheDocument();
    const end = await screen.findByRole('button', { name: ru['pf.revoke'] });
    await user.click(end);
    expect(api.revokeSession).toHaveBeenCalledWith('other');
    await user.type(screen.getByLabelText(ru['pf.current']), 'current-fixture');
    await user.type(screen.getByLabelText(ru['pf.next']), 'next-fixture');
    await user.type(screen.getByLabelText(ru['pf.repeat']), 'next-fixture');
    await user.click(screen.getByRole('button', { name: ru['pf.applyPassword'] }));
    expect(api.changePassword).toHaveBeenCalledWith('current-fixture', 'next-fixture');
    await screen.findByText(ru['pf.passwordChanged']);
    expect(screen.getByLabelText(ru['pf.next'])).toHaveValue('');
    expect(dumpStorage()).not.toContain('fixture');
  });
});
