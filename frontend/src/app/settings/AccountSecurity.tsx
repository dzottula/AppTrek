import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import type { OwnSession } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import { Button } from '../../shared/ui';

export function AccountSecurity() {
  const client = useApiClient();
  const { t, lang } = useI18n();
  const [rows, setRows] = useState<OwnSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setFailed(false);
    setRows(null);
    try {
      setRows((await client.listSessions()).sessions);
    } catch {
      setFailed(true);
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const current = String(values.get('current'));
    const next = String(values.get('next'));
    setMessage('');
    setError('');
    if (next !== values.get('repeat') || current === next) {
      setError(t('pf.passwordMismatch'));
      return;
    }
    setBusy(true);
    try {
      await client.changePassword(current, next);
      form.reset();
      setMessage(t('pf.passwordChanged'));
      await load();
    } catch (e) {
      form.reset();
      setError(t(e instanceof ApiError && e.status === 400 ? 'pf.wrongPassword'
        : e instanceof ApiError && e.status === 429 ? 'pf.tryLater' : 'pf.changeFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setMessage('');
    setError('');
    setBusy(true);
    try {
      await client.revokeSession(id);
      setMessage(t('pf.revoked'));
    } catch {
      setError(t('pf.revokeFailed'));
    } finally {
      await load();
      setBusy(false);
    }
  }

  return (
    <section className="card stack">
      <h3 id="password">{t('pf.passwordChange')}</h3>
      <form className="stack" onSubmit={submit}>
        <p className="hint">{t('pf.passwordPolicy')}</p>
        {(['current', 'next', 'repeat'] as const).map(name => (
          <label key={name}>{t(`pf.${name}`)}
            <input name={name} type="password" autoComplete={name === 'current' ? 'current-password' : 'new-password'}
              minLength={8} maxLength={256} required disabled={busy} />
          </label>
        ))}
        <div className="row-actions">
          <Button type="submit" disabled={busy}>{t('pf.applyPassword')}</Button>
          <Button type="reset" disabled={busy} onClick={() => { setMessage(''); setError(''); }}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
      {busy && <p role="status">{t('common.loading')}</p>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <h3 id="sessions">{t('pf.sessions')}</h3>
      {failed && <p role="alert">{t('pf.loadFailed')}</p>}
      {!rows && !failed && !busy && <p role="status">{t('common.loading')}</p>}
      {rows?.map(row => (
        <div key={row.id} className="setting">
          <strong>{row.current ? t('pf.thisSession') : t('pf.otherSession')}</strong>
          <span>{t('pf.started')} {new Date(row.created_at).toLocaleString(lang)}</span>
          <span>{t('pf.lastSeen')} {new Date(row.last_seen_at).toLocaleString(lang)}</span>
          <span>{t('pf.expires')} {new Date(row.expires_at).toLocaleString(lang)}</span>
          {!row.current && <Button disabled={busy} onClick={() => void revoke(row.id)}>{t('pf.revoke')}</Button>}
        </div>
      ))}
      <Button disabled={busy || (!rows && !failed)} onClick={() => void load()}>{t('gateway.refresh')}</Button>
    </section>
  );
}
