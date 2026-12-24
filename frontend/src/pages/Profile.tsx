import { AccountSecurity } from '../app/settings/AccountSecurity';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { TotpEnableResponse } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useProjects } from '../app/ProjectsProvider';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useTheme, type Theme } from '../theme/ThemeProvider';
import { Button, Dialog, FormField, Tabs } from '../shared/ui';

type ProfileTab = 'pf.tabInterface' | 'pf.tabAccount';

const TAB_KEYS: ProfileTab[] = ['pf.tabInterface', 'pf.tabAccount'];

const MEMBERSHIP_ROLE: Record<string, TranslationKey> = {
  owner: 'team.roleOwner',
  admin: 'team.roleAdmin',
  member: 'team.roleMember',
  viewer: 'team.roleViewer',
};

function roleLabel(role: string, t: (key: TranslationKey) => string): string {
  return MEMBERSHIP_ROLE[role] ? t(MEMBERSHIP_ROLE[role]) : role;
}

/** Часовой пояс определяется браузером и показывается честно, без правок. */
function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return '—';
  }
}

export function Profile() {
  const { t, lang, setLang } = useI18n();
  const { theme, setTheme } = useTheme();
  const { session, refresh } = useAuth();
  const client = useApiClient();
  const { projects } = useProjects();

  const location = useLocation();
  const [tab, setTab] = useState<ProfileTab>(new URLSearchParams(location.search).get('tab') === 'account' ? 'pf.tabAccount' : 'pf.tabInterface');
  useEffect(() => {
    if (tab === 'pf.tabAccount') document.getElementById(location.hash.slice(1))?.scrollIntoView?.();
  }, [tab,location.hash]);

  // Состояние TOTP. Секрет и резервные коды живут только в этом состоянии
  // компонента: ни localStorage, ни sessionStorage, ни логи не используются.
  const [totpSetup, setTotpSetup] = useState<TotpEnableResponse | null>(null);
  const [totpEnabling, setTotpEnabling] = useState(false);
  const [totpEnableError, setTotpEnableError] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpVerifying, setTotpVerifying] = useState(false);
  const [totpVerifyError, setTotpVerifyError] = useState<string | null>(null);
  const [totpSuccess, setTotpSuccess] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disablePending, setDisablePending] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);
  const [disableDone, setDisableDone] = useState(false);

  const totpEnabled = session?.totp_enabled ?? false;
  const participant = session?.participant ?? null;

  useEffect(() => {
    if (totpEnabled) {
      // После успешного включения сервер больше не возвращает секрет:
      // локальные черновики настройки очищаются немедленно.
      setTotpSetup(null);
      setTotpCode('');
    }
  }, [totpEnabled]);

  async function onEnable() {
    setTotpEnabling(true);
    setTotpEnableError(null);
    setTotpVerifyError(null);
    setTotpSuccess(false);
    try {
      const setup = await client.totpEnable();
      setTotpSetup(setup);
    } catch (err) {
      setTotpEnableError(describeApiError(err, t).message);
    } finally {
      setTotpEnabling(false);
    }
  }

  async function onVerify(event: FormEvent) {
    event.preventDefault();
    if (!totpCode.trim()) {
      return;
    }
    setTotpVerifying(true);
    setTotpVerifyError(null);
    try {
      await client.totpVerify(totpCode.trim());
      // Успех только по ответу сервера: секрет и коды стираются из состояния.
      setTotpSetup(null);
      setTotpCode('');
      setTotpSuccess(true);
      await refresh();
    } catch {
      // Причина не раскрывается деталями сервера: честный общий текст,
      // форма остаётся открытой для повторной попытки.
      setTotpVerifyError(t('pf.totpVerifyFailed'));
    } finally {
      setTotpVerifying(false);
    }
  }

  async function onDisable() {
    setDisablePending(true);
    setDisableError(null);
    try {
      await client.totpDisable(disablePassword);
      setDisableOpen(false);
      setDisablePassword('');
      setDisableDone(true);
      await refresh();
    } catch (err) {
      setDisableError(describeApiError(err, t).message);
    } finally {
      setDisablePending(false);
    }
  }

  async function copyText(value: string, index: number | null) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedIndex(index);
    } catch {
      setCopiedIndex(null);
    }
  }

  const themeOptions: Array<{ id: Theme; labelKey: TranslationKey }> = [
    { id: 'dark', labelKey: 'pf.themeDark' },
    { id: 'light', labelKey: 'pf.themeLight' },
  ];

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('pf.title')}</h1>
          <p className="muted">{t('pf.subtitle')}</p>
        </div>
      </div>

      <section className="card">
        <dl className="kv">
          <dt>{t('pf.fieldName')}</dt>
          <dd>{participant?.display_name ?? '—'}</dd>
          <dt>{t('pf.fieldHandle')}</dt>
          <dd>@{participant?.handle ?? '—'}</dd>
          <dt>{t('pf.fieldKind')}</dt>
          <dd>
            {participant
              ? participant.kind === 'human'
                ? t('pt.kindHuman')
                : t('pt.kindAi')
              : '—'}
          </dd>
          <dt>{t('pf.fieldId')}</dt>
          <dd>
            <code>{participant?.id ?? '—'}</code>
          </dd>
        </dl>
        <h3>{t('pf.memberships')}</h3>
        {(session?.memberships ?? []).length === 0 ? (
          <p className="muted">—</p>
        ) : (
          <ul className="event-list">
            {(session?.memberships ?? []).map((membership, index) => {
              const project =
                membership.scope_kind === 'project' && membership.scope_id
                  ? projects.find((entry) => entry.id === membership.scope_id)
                  : undefined;
              return (
                <li className="event-item" key={`${membership.scope_kind}-${membership.scope_id ?? 'instance'}-${index}`}>
                  <div className="event-head">
                    <span>
                      {t('pf.membershipScope')}:{' '}
                      {membership.scope_kind === 'project' ? (
                        project ? (
                          <Link
                            className="link"
                            to={`/projects/${project.id}/overview`}
                          >
                            {project.name}
                          </Link>
                        ) : (
                          <>
                            <code>{membership.scope_id ?? '—'}</code>{' '}
                            <span className="muted">{t('pf.membershipUnknown')}</span>
                          </>
                        )
                      ) : (
                        t('settings.installation')
                      )}
                    </span>
                    <span className="chip">
                      {membership.scope_kind === 'instance' && membership.role === 'admin'
                        ? t('shell.roleAdmin') : roleLabel(membership.role, t)}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <Tabs
        tabs={TAB_KEYS.map((key) => ({ id: key, label: t(key) }))}
        active={tab}
        onChange={(id) => setTab(id as ProfileTab)}
        ariaLabel={t('pf.title')}
      />

      {tab === 'pf.tabInterface' ? (
        <>
          <section className="card">
            <h3>{t('pf.theme')}</h3>
            <div className="tabs" aria-label={t('pf.theme')}>
              {themeOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={theme === option.id ? 'active' : ''}
                  aria-pressed={theme === option.id}
                  onClick={() => setTheme(option.id)}
                >
                  {t(option.labelKey)}
                </button>
              ))}
            </div>
            <h3>{t('pf.language')}</h3>
            <div className="tabs" aria-label={t('pf.language')}>
              <button
                type="button"
                className={lang === 'ru' ? 'active' : ''}
                aria-pressed={lang === 'ru'}
                onClick={() => setLang('ru')}
              >
                Русский (RU)
              </button>
              <button
                type="button"
                className={lang === 'en' ? 'active' : ''}
                aria-pressed={lang === 'en'}
                onClick={() => setLang('en')}
              >
                English (EN)
              </button>
            </div>
            <h3>{t('pf.timezone')}</h3>
            <p>
              <code>{browserTimezone()}</code>{' '}
              <span className="muted">{t('pf.timezoneNote')}</span>
            </p>
            <h3>{t('pf.notifications')}</h3>
            <p className="muted" role="status">
              {t('pf.notificationsMissing')}
            </p>
          </section>
        </>
      ) : null}

      {tab === 'pf.tabAccount' ? (
        <>
          <section className="card" id="totp" data-testid="totp-section">
            <h3>{t('pf.totp')}</h3>
            <dl className="kv">
              <dt>{t('pf.totpStatus')}</dt>
              <dd>{totpEnabled ? t('pf.totpEnabled') : t('pf.totpDisabled')}</dd>
            </dl>
            {totpSuccess ? (
              <div className="notice" role="status" data-testid="totp-success">
                {t('pf.totpSuccess')}
              </div>
            ) : null}
            {disableDone ? (
              <div className="notice" role="status" data-testid="totp-disabled-done">
                {t('pf.totpDisabledDone')}
              </div>
            ) : null}

            {!totpEnabled ? (
              <>
                <ErrorBanner message={totpEnableError} />
                {totpSetup === null ? (
                  <Button
                    variant="primary"
                    pending={totpEnabling}
                    onClick={() => void onEnable()}
                    data-testid="totp-enable"
                  >
                    {totpEnabling ? t('pf.totpEnabling') : t('pf.totpEnable')}
                  </Button>
                ) : (
                  <form className="form" onSubmit={onVerify} data-testid="totp-setup">
                    <p className="hint">{t('pf.totpCodesWarning')}</p>
                    <dl className="kv">
                      <dt>{t('pf.totpSecret')}</dt>
                      <dd>
                        <code data-testid="totp-secret">{totpSetup.secret}</code>{' '}
                        <Button
                          onClick={() => void copyText(totpSetup.secret, -1)}
                        >
                          {copiedIndex === -1 ? t('team.copied') : t('team.copy')}
                        </Button>
                      </dd>
                      <dt>{t('pf.totpUri')}</dt>
                      <dd>
                        <code className="spec-body" data-testid="totp-uri">
                          {totpSetup.provisioning_uri}
                        </code>{' '}
                        <Button
                          onClick={() => void copyText(totpSetup.provisioning_uri, -2)}
                        >
                          {copiedIndex === -2 ? t('team.copied') : t('team.copy')}
                        </Button>
                      </dd>
                    </dl>
                    <h4>{t('pf.totpCodes')}</h4>
                    <p className="hint">{t('pf.totpCodesWarning')}</p>
                    <ul className="totp-codes">
                      {totpSetup.backup_codes.map((code, index) => (
                        <li key={code}>
                          <code data-testid="totp-backup-code">{code}</code>{' '}
                          <Button onClick={() => void copyText(code, index)}>
                            {copiedIndex === index ? t('team.copied') : t('team.copy')}
                          </Button>
                        </li>
                      ))}
                    </ul>
                    <ErrorBanner message={totpVerifyError} />
                    <FormField label={t('pf.totpCode')} htmlFor="totp-code">
                      <input
                        id="totp-code"
                        value={totpCode}
                        onChange={(event) => setTotpCode(event.target.value)}
                        autoComplete="one-time-code"
                        required
                      />
                    </FormField>
                    <Button
                      type="submit"
                      variant="primary"
                      pending={totpVerifying}
                      disabled={!totpCode.trim()}
                    >
                      {totpVerifying ? t('pf.totpVerifying') : t('pf.totpVerify')}
                    </Button>
                  </form>
                )}
              </>
            ) : (
              <>
                <ErrorBanner message={disableError} />
                <Button variant="danger" onClick={() => setDisableOpen(true)}>
                  {t('pf.totpDisableConfirm')}
                </Button>
              </>
            )}
          </section>

          <AccountSecurity />
        </>
      ) : null}

      <Dialog
        open={disableOpen}
        onClose={() => setDisableOpen(false)}
        title={t('pf.totpDisableTitle')}
        actions={
          <>
            <Button
              onClick={() => setDisableOpen(false)}
              disabled={disablePending}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              pending={disablePending}
              disabled={!disablePassword}
              onClick={() => void onDisable()}
            >
              {t('pf.totpDisableConfirm')}
            </Button>
          </>
        }
      >
        <p className="muted">{t('pf.totpDisableText')}</p>
        <ErrorBanner message={disableError} />
        <FormField label={t('pf.totpDisablePassword')} htmlFor="totp-disable-password">
          <input
            id="totp-disable-password"
            type="password"
            value={disablePassword}
            onChange={(event) => setDisablePassword(event.target.value)}
            autoComplete="current-password"
            required
          />
        </FormField>
      </Dialog>
    </div>
  );
}
