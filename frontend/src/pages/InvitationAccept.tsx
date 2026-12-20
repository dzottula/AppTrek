import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { deriveHandleFromEmail } from '../utils/handle';

function invitationError(
  error: unknown,
  t: (key: TranslationKey) => string,
): string {
  if (error instanceof ApiError) {
    const detail = error.detail.toLowerCase();
    if (detail.includes('invitation expired')) {
      return t('invite.error.expired');
    }
    if (detail.includes('invitation revoked')) {
      return t('invite.error.revoked');
    }
    if (detail.includes('already accepted')) {
      return t('invite.error.alreadyAccepted');
    }
    if (detail.includes('email does not match')) {
      return t('invite.error.emailMismatch');
    }
    if (detail.includes('handle already taken')) {
      return t('invite.error.handleTaken');
    }
    if (detail.includes('password does not match')) {
      return t('invite.error.passwordMismatch');
    }
    if (detail.includes('token required')) {
      return t('invite.error.tokenRequired');
    }
    if (detail.includes('required for a new account')) {
      return t('invite.error.newAccountFields');
    }
    if (detail.includes('not found')) {
      return t('invite.error.notFound');
    }
    if (error.status === 401) {
      return t('auth.totp.invalid');
    }
    if (error.status === 429) {
      return t('error.rate_limited');
    }
    if (error.status === 422) {
      return t('invite.error.invalidInput');
    }
    if (error.reason_code === 'network_error') {
      return t('error.network');
    }
  }
  return describeApiError(error, t).message;
}

export function InvitationAccept() {
  const { t } = useI18n();
  const { acceptInvitation, acceptInvitationTotp } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const invitationId = params.get('id');

  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [handle, setHandle] = useState('');
  const [handleTouched, setHandleTouched] = useState(false);
  const [password, setPassword] = useState('');
  const [existingAccount, setExistingAccount] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState('');

  function finish() {
    navigate('/', { state: { flash: 'invite.joined' } });
  }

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

  function onExistingToggle(checked: boolean) {
    setExistingAccount(checked);
    if (!checked && !handleTouched) {
      setHandle(deriveHandleFromEmail(email));
    }
  }

  async function onPasswordSubmit(event: FormEvent) {
    event.preventDefault();
    if (!invitationId) {
      return;
    }
    const trimmedToken = token.trim();
    if (!trimmedToken) {
      setError(t('invite.error.tokenRequired'));
      return;
    }
    const trimmedName = displayName.trim();
    const trimmedHandle = handle.trim();
    if (!existingAccount && !trimmedName) {
      setError(t('invite.error.newAccountFields'));
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await acceptInvitation(invitationId, {
        email: email.trim(),
        password,
        token: trimmedToken,
        ...(existingAccount
          ? {}
          : {
              display_name: trimmedName,
              ...(trimmedHandle ? { handle: trimmedHandle } : {}),
            }),
      });
      if (result.totp_required) {
        setChallengeId(result.challenge_id);
        setCode('');
        return;
      }
      finish();
    } catch (err) {
      setError(invitationError(err, t));
    } finally {
      setPending(false);
    }
  }

  async function onTotpSubmit(event: FormEvent) {
    event.preventDefault();
    if (!invitationId || !challengeId) {
      return;
    }
    setPending(true);
    setError(null);
    try {
      await acceptInvitationTotp(invitationId, {
        challenge_id: challengeId,
        code: code.trim(),
        token: token.trim() || undefined,
      });
      finish();
    } catch (err) {
      setError(invitationError(err, t));
    } finally {
      setPending(false);
    }
  }

  if (!invitationId) {
    return (
      <div className="auth-card">
        <h2>{t('invite.title')}</h2>
        <div className="error-banner" role="alert">
          {t('invite.invalidLink')}
        </div>
        <Link className="link" to="/login">
          {t('invite.backToLogin')}
        </Link>
      </div>
    );
  }

  if (challengeId) {
    return (
      <div className="auth-card">
        <h2>{t('auth.totp.title')}</h2>
        <p className="muted">{t('auth.totp.hint')}</p>
        {error ? (
          <div className="error-banner" role="alert" data-testid="invitation-error">
            {error}
          </div>
        ) : null}
        <form className="form" onSubmit={onTotpSubmit}>
          <label className="field">
            <span>{t('auth.totp.code')}</span>
            <input
              type="text"
              autoComplete="one-time-code"
              inputMode="numeric"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
              autoFocus
            />
          </label>
          <button type="submit" className="button primary" disabled={pending}>
            {pending ? t('auth.totp.submitting') : t('auth.totp.submit')}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="auth-card">
      <h2>{t('invite.title')}</h2>
      <p className="muted">{t('invite.subtitle')}</p>
      {error ? (
        <div className="error-banner" role="alert" data-testid="invitation-error">
          {error}
        </div>
      ) : null}
      <form className="form" onSubmit={onPasswordSubmit}>
        <label className="field">
          <span>{t('invite.token')}</span>
          <input
            type="text"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            required
            autoFocus
          />
        </label>
        <p className="hint">{t('invite.tokenHint')}</p>
        <label className="field">
          <span>{t('invite.email')}</span>
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            required
          />
        </label>
        <label className="field checkbox-field">
          <input
            type="checkbox"
            checked={existingAccount}
            onChange={(event) => onExistingToggle(event.target.checked)}
          />
          <span>{t('invite.existingToggle')}</span>
        </label>
        {existingAccount ? (
          <p className="hint">{t('invite.existingHint')}</p>
        ) : (
          <>
            <label className="field">
              <span>{t('invite.displayName')}</span>
              <input
                type="text"
                autoComplete="name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                required
              />
            </label>
            <label className="field">
              <span>{t('invite.handle')}</span>
              <input
                type="text"
                autoComplete="username"
                pattern="[a-z0-9_.-]{3,32}"
                value={handle}
                onChange={(event) => onHandleChange(event.target.value)}
              />
            </label>
          </>
        )}
        <label className="field">
          <span>{t('invite.password')}</span>
          <input
            type="password"
            autoComplete={existingAccount ? 'current-password' : 'new-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            minLength={8}
          />
          <span className="hint">{t('invite.passwordHint')}</span>
        </label>
        <button type="submit" className="button primary" disabled={pending}>
          {pending ? t('invite.submitting') : t('invite.submit')}
        </button>
      </form>
      <Link className="link" to="/login">
        {t('invite.backToLogin')}
      </Link>
    </div>
  );
}
