import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { BrandLogo } from '../shared/ui';

export function Login() {
  const { t } = useI18n();
  const { login, loginTotp, logout, logoutStatus } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [backupMode, setBackupMode] = useState(false);
  const [pending, setPending] = useState(false);
  const [retryingLogout, setRetryingLogout] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onRetryLogout() {
    setRetryingLogout(true);
    try {
      await logout();
    } finally {
      setRetryingLogout(false);
    }
  }

  async function onPasswordSubmit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await login(email, password);
      if (result.totp_required) {
        setChallengeId(result.challenge_id);
        setCode('');
        setBackupMode(false);
      } else {
        navigate('/projects', { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(t('auth.invalidCredentials'));
      } else {
        setError(describeApiError(err, t).message);
      }
    } finally {
      setPending(false);
    }
  }

  async function onTotpSubmit(event: FormEvent) {
    event.preventDefault();
    if (!challengeId) {
      return;
    }
    setPending(true);
    setError(null);
    try {
      await loginTotp(challengeId, code.trim());
      navigate('/projects', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(t('auth.totp.invalid'));
      } else {
        setError(describeApiError(err, t).message);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="auth-card">
      <div className="auth-brand">
        <BrandLogo variant="tagline" />
      </div>
      <h2>{challengeId ? t('auth.totp.title') : t('auth.login.title')}</h2>
      {challengeId ? (
        <p className="muted">{backupMode ? t('auth.totp.backupHint') : t('auth.totp.hint')}</p>
      ) : (
        <p className="muted">{t('auth.login.subtitle')}</p>
      )}

      {logoutStatus === 'unavailable' && <p role="alert">{t('error.network')}</p>}
      {logoutStatus === 'expired' && <p role="alert">{t('error.session_expired')}</p>}
      {logoutStatus === 'unconfirmed' ? (
        <div className="notice" role="alert" data-testid="logout-unconfirmed">
          <p>{t('auth.logout.unconfirmed')}</p>
          <button
            type="button"
            className="button"
            onClick={() => void onRetryLogout()}
            disabled={retryingLogout || pending}
          >
            {retryingLogout
              ? t('auth.logout.retrying')
              : t('auth.logout.retry')}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="error-banner" role="alert" data-testid="login-error">
          {error}
        </div>
      ) : null}

      {challengeId ? (
        <form className="form" onSubmit={onTotpSubmit}>
          <label className="field">
            <span>{t('auth.totp.code')}</span>
            <input
              type="text"
              autoComplete="one-time-code"
              inputMode={backupMode ? 'text' : 'numeric'}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
              autoFocus
            />
          </label>
          <button type="submit" className="button primary" disabled={pending || retryingLogout}>
            {pending ? t('auth.totp.submitting') : t('auth.totp.submit')}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => {
              setBackupMode((value) => !value);
              setCode('');
            }}
          >
            {backupMode ? t('auth.totp.standardLink') : t('auth.totp.backupLink')}
          </button>
        </form>
      ) : (
        <form className="form" onSubmit={onPasswordSubmit}>
          <label className="field">
            <span>{t('auth.email')}</span>
            <input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              autoFocus
            />
          </label>
          <label className="field">
            <span>{t('auth.password')}</span>
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </label>
          <button type="submit" className="button primary" disabled={pending || retryingLogout}>
            {pending ? t('auth.signingIn') : t('auth.signIn')}
          </button>
        </form>
      )}

      {!challengeId ? (
        <Link className="link" to="/setup">
          {t('auth.setupLink')}
        </Link>
      ) : null}
    </div>
  );
}
