import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { deriveHandleFromEmail } from '../utils/handle';

export function Setup() {
  const { t } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [handle, setHandle] = useState('');
  const [handleTouched, setHandleTouched] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function onEmailChange(value: string) {
    setEmail(value);
    if (!handleTouched) {
      setHandle(deriveHandleFromEmail(value));
    }
  }

  function onHandleChange(value: string) {
    setHandleTouched(true);
    setHandle(value);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      await client.bootstrap(
        {
          email: email.trim(),
          password,
          handle: handle.trim(),
          display_name: displayName.trim(),
        },
        setupToken.trim() || undefined,
      );
      navigate('/login', { replace: true });
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 409 || err.reason_code === 'owner_exists')
      ) {
        setError(t('auth.setup.ownerExists'));
      } else if (
        err instanceof ApiError &&
        (err.status === 403 || err.reason_code === 'bootstrap_restricted')
      ) {
        setError(t('auth.setup.tokenInvalid'));
      } else {
        setError(describeApiError(err, t).message);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="auth-card">
      <h2>{t('auth.setup.title')}</h2>
      <p className="muted">{t('auth.setup.subtitle')}</p>

      {error ? (
        <div className="error-banner" role="alert" data-testid="setup-error">
          {error}
        </div>
      ) : null}

      <form className="form" onSubmit={onSubmit}>
        <label className="field">
          <span>{t('auth.email')}</span>
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            required
            autoFocus
          />
        </label>
        <label className="field">
          <span>{t('auth.password')}</span>
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            minLength={8}
            maxLength={256}
            required
          />
          <span className="hint">{t('auth.setup.passwordHint')}</span>
        </label>
        <label className="field">
          <span>{t('auth.setup.handle')}</span>
          <input
            type="text"
            autoComplete="off"
            value={handle}
            onChange={(event) => onHandleChange(event.target.value)}
            pattern="[a-z0-9_.-]{3,32}"
            minLength={3}
            maxLength={32}
            required
          />
          <span className="hint">{t('auth.setup.handleHint')}</span>
        </label>
        <label className="field">
          <span>{t('auth.setup.displayName')}</span>
          <input
            type="text"
            autoComplete="name"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            maxLength={200}
            required
          />
        </label>
        <label className="field">
          <span>{t('auth.setup.setupToken')}</span>
          <input
            type="text"
            className="mono"
            autoComplete="off"
            value={setupToken}
            onChange={(event) => setSetupToken(event.target.value)}
          />
          <span className="hint">{t('auth.setup.setupTokenHint')}</span>
        </label>
        <button type="submit" className="button primary" disabled={pending}>
          {pending ? t('auth.setup.submitting') : t('auth.setup.submit')}
        </button>
      </form>

      <Link className="link" to="/login">
        {t('auth.setup.haveAccount')}
      </Link>
    </div>
  );
}
