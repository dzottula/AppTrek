import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  accountRequest,
  type ChatPlanActionResult,
  type ChatPlanLoginState,
  type ChatPlanPollResponse,
  type ChatPlanStartResponse,
  type ChatPlanStatus,
} from '../../api/client';
import { useI18n } from '../../i18n';
import { explain } from '../../pages/logReasons';
import { Button, Dialog, ConfirmDialog } from '../../shared/ui';

/** Default page when the server response is not yet known. */
export const CHATGPT_DEVICE_PAGE = 'https://auth.openai.com/codex/device';

/** Key of the unfinished device login kept for an account (session-scoped). */
export function operationStorageKey(accountId: string): string {
  return `provider_op:${accountId}`;
}

function readOperation(accountId: string): string | null {
  try {
    return sessionStorage.getItem(operationStorageKey(accountId));
  } catch {
    return null;
  }
}

function writeOperation(accountId: string, operationId: string | null): void {
  try {
    if (operationId) {
      sessionStorage.setItem(operationStorageKey(accountId), operationId);
    } else {
      sessionStorage.removeItem(operationStorageKey(accountId));
    }
  } catch {
    // sessionStorage may be unavailable; the flow still runs in this mount.
  }
}

/** "mm:ss" countdown; negative values are clamped to zero. */
export function formatCountdown(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** Poll interval from the server, never less than two seconds. */
export function pollDelay(interval: number): number {
  const value = Number.isFinite(interval) && interval > 0 ? interval : 2;
  return Math.max(value, 2);
}

export interface ChatPlanFieldsProps {
  accountId?: string;
  enabled: boolean;
  name: string;
  timeout: number;
  lock: (value: boolean) => void;
  onSaved: () => Promise<void>;
  onConnected: (id: string, catalogOk: boolean) => Promise<void>;
}

interface Attempt {
  operation_id: string;
  user_code: string;
  verification_url: string;
  interval: number;
  remaining: number;
}

type Step =
  | { kind: 'idle' }
  | { kind: 'waiting'; attempt: Attempt; state: 'pending' | 'authorized' }
  | {
      kind: 'ended';
      state: Exclude<ChatPlanLoginState, 'pending' | 'authorized' | 'cancelled'>;
      error?: string | null;
    };

export function ChatPlanFields({ accountId, enabled, name, timeout, lock, onSaved, onConnected }: ChatPlanFieldsProps) {
  const { t, lang } = useI18n();
  const ru = lang === 'ru';
  const account = accountId ?? '00000000-0000-0000-0000-000000000000';
  const [confirmLogin, setConfirmLogin] = useState(false);
  const [status, setStatus] = useState<ChatPlanStatus>();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<'' | 'revocation_pending'>('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [copied, setCopied] = useState(false);
  const operationRef = useRef<string | null>(readOperation(account));
  const aliveRef = useRef(true);
  const pollTimer = useRef<number | null>(null);
  const tickTimer = useRef<number | null>(null);

  useEffect(() => {
    lock(busy || step.kind === 'waiting');
    return () => lock(false);
  }, [busy, step.kind, lock]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof ApiError ? e.reason_code : 'network_error');
  }, []);

  const refresh = useCallback(async () => {
    const next = await accountRequest<ChatPlanStatus>(account, 'status');
    if (aliveRef.current) setStatus(next);
  }, [account]);

  const stopTimers = useCallback(() => {
    if (pollTimer.current !== null) {
      window.clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
    if (tickTimer.current !== null) {
      window.clearInterval(tickTimer.current);
      tickTimer.current = null;
    }
  }, []);

  const clearOperation = useCallback(() => {
    operationRef.current = null;
    writeOperation(account, null);
  }, [account]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh().catch(fail);
    return () => {
      aliveRef.current = false;
      stopTimers();
    };
  }, [refresh, fail, stopTimers]);

  const finish = useCallback(async (operationId: string) => {
    if (operationRef.current !== operationId) return;
    const result = await accountRequest<{provider_id: string; catalog_ok: boolean}>(
      account, 'finish', {operation_id: operationId, name, timeout_seconds: timeout},
    );
    if (!aliveRef.current) return;
    clearOperation();
    setStep({kind: 'idle'});
    setConsent(false);
    setConfirmLogin(false);
    await onConnected(result.provider_id, result.catalog_ok);
    if (accountId && aliveRef.current) await refresh();
  }, [accountId, account, clearOperation, name, timeout, refresh, onConnected]);

  const runPoll = useCallback(
    (operationId: string) => {
      stopTimers();
      const pollOnce = async () => {
        try {
          const reply = await accountRequest<ChatPlanPollResponse>(account, 'poll', {
            operation_id: operationId,
          });
          if (!aliveRef.current || operationRef.current !== operationId) return;
          if (reply.state === 'pending') {
            setStep((s) =>
              s.kind === 'waiting'
                ? {
                    ...s,
                    state: 'pending',
                    attempt: {
                      ...s.attempt,
                      user_code: reply.user_code ?? s.attempt.user_code,
                      interval: pollDelay(reply.interval),
                      remaining: reply.remaining_s,
                    },
                  }
                : s,
            );
            pollTimer.current = window.setTimeout(
              () => void pollOnce(),
              pollDelay(reply.interval) * 1000,
            );
            return;
          }
          if (reply.state === 'authorized') {
            setStep((s) =>
              s.kind === 'waiting'
                ? {
                    ...s,
                    state: 'authorized',
                    attempt: { ...s.attempt, remaining: reply.remaining_s },
                  }
                : s,
            );
            stopTimers();
            await finish(operationId);
            return;
          }
          stopTimers();
          clearOperation();
          if (reply.state === 'cancelled') {
            setStep({ kind: 'idle' });
          } else {
            setStep({
              kind: 'ended',
              state: reply.state,
              error: reply.error ?? null,
            });
          }
        } catch (e) {
          if (!aliveRef.current || operationRef.current !== operationId) return;
          stopTimers();
          clearOperation();
          setStep({
            kind: 'ended',
            state: 'failed',
            error: e instanceof ApiError ? e.reason_code : 'network_error',
          });
        }
      };
      void pollOnce();
      tickTimer.current = window.setInterval(() => {
        setStep((s) =>
          s.kind === 'waiting' && s.state === 'pending'
            ? {
                ...s,
                attempt: {
                  ...s.attempt,
                  remaining: Math.max(0, s.attempt.remaining - 1),
                },
              }
            : s,
        );
      }, 1000);
    },
    [clearOperation, finish, account, stopTimers],
  );

  // Resume an unfinished attempt after a reload: the operation id lives in
  // sessionStorage under the account key and the server answers its state.
  useEffect(() => {
    const saved = operationRef.current;
    if (!saved) return;
    let cancelled = false;
    void (async () => {
      try {
        const reply = await accountRequest<ChatPlanPollResponse>(account, 'poll', {
          operation_id: saved,
        });
        if (cancelled || !aliveRef.current) return;
        if (reply.state === 'pending') {
          setStep({
            kind: 'waiting',
            state: 'pending',
            attempt: {
              operation_id: saved,
              user_code: reply.user_code ?? '',
              verification_url: CHATGPT_DEVICE_PAGE,
              interval: pollDelay(reply.interval),
              remaining: reply.remaining_s,
            },
          });
          runPoll(saved);
        } else if (reply.state === 'authorized') {
          setStep({
            kind: 'waiting',
            state: 'authorized',
            attempt: {
              operation_id: saved,
              user_code: '',
              verification_url: CHATGPT_DEVICE_PAGE,
              interval: 2,
              remaining: reply.remaining_s,
            },
          });
          await finish(saved);
        } else {
          clearOperation();
          setStep(
            reply.state === 'cancelled'
              ? { kind: 'idle' }
              : { kind: 'ended', state: reply.state, error: reply.error ?? null },
          );
        }
      } catch (e) {
        // chatgpt_state: the attempt belongs to another session or ended.
        clearOperation();
        if (!(e instanceof ApiError && e.reason_code === 'chatgpt_state')) fail(e);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account]);

  async function perform(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  function start() {
    if (!consent) return;
    setConfirmLogin(false);
    setError('');
    setNotice('');
    setBusy(true);
    void (async () => {
      try {
        const started = await accountRequest<ChatPlanStartResponse>(account, 'start', {
          consent: true, shared: true,
        });
        if (!aliveRef.current) return;
        operationRef.current = started.operation_id;
        writeOperation(account, started.operation_id);
        setStep({
          kind: 'waiting',
          state: 'pending',
          attempt: {
            operation_id: started.operation_id,
            user_code: started.user_code,
            verification_url: started.verification_url,
            interval: pollDelay(started.interval),
            remaining: started.expires_in,
          },
        });
        runPoll(started.operation_id);
      } catch (e) {
        fail(e);
      } finally {
        setBusy(false);
      }
    })();
  }

  const cancelLogin = useCallback(
    async (operationId: string) => {
      stopTimers();
      clearOperation();
      try {
        const result = await accountRequest<ChatPlanActionResult>(account, 'cancel', {
          operation_id: operationId,
        });
        if (result.revocation_pending) setNotice('revocation_pending');
      } catch {
        // Отмена — локальное действие: исходное состояние показываем всегда.
      }
      setStep({ kind: 'idle' });
      setConsent(false);
      setCopied(false);
    },
    [clearOperation, account, stopTimers],
  );

  async function disconnect() {
    setConfirmDisconnect(false);
    await perform(async () => {
      const result = await accountRequest<ChatPlanActionResult>(account, 'disconnect');
      stopTimers();
      clearOperation();
      setStep({ kind: 'idle' });
      setConsent(false);
      setConfirmLogin(false);
      setNotice(result.revocation_pending ? 'revocation_pending' : '');
      await refresh();
      await onSaved();
    });
  }

  function copyCode(code: string) {
    if (!code || !navigator.clipboard) return;
    void navigator.clipboard.writeText(code).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  }

  const blockedReason = error || status?.reason;
  const isConnected = Boolean(status?.connected);
  const upgrade = isConnected && !status?.needs_login && status?.shared_consent === false && !!status.consent_version;
  async function confirmScope() {
    if (!upgrade || !consent || busy) return;
    dismissConsent();
    await perform(async () => {
      await accountRequest(account, 'confirm-scope', {consent: true, shared: true, consent_version: status.consent_version});
      await refresh();
      await onSaved();
    });
  }
  const canLogin = !isConnected || status?.needs_login || status?.shared_consent === false;
  function dismissConsent() {
    setConfirmLogin(false);
    setConsent(false);
  }
  return (
    <div className="pm-field" data-testid="chatplan-card">
      {blockedReason && (
        <p role="alert" className="log-error">
          {explain(blockedReason, ru)} · {blockedReason}
        </p>
      )}
      {blockedReason && !status && (
        <Button disabled={busy} onClick={() => void perform(refresh)}>
          {t('chatplan.checkAgain')}
        </Button>
      )}
      {notice === 'revocation_pending' && (
        <p role="status" className="notice" data-testid="chatplan-revocation-pending">
          {t('chatplan.revocationPending')}
        </p>
      )}

      {step.kind === 'idle' && isConnected && (
        <details>
          <summary>{t('chatplan.account')} · {status?.needs_login
            ? (ru ? 'Требуется новый вход' : 'Sign in again')
            : (ru ? 'Вход выполнен' : 'Signed in')}</summary>
          <p>{status?.account_email || (ru ? 'Адрес аккаунта недоступен' : 'Account email unavailable')}</p>
          <Button variant="danger" disabled={busy} onClick={() => setConfirmDisconnect(true)}
            data-testid="chatplan-disconnect">{t('chatplan.disconnect')}</Button>
        </details>
      )}
      {step.kind === 'idle' && status?.enabled && canLogin && !confirmLogin && (
        <Button onClick={() => setConfirmLogin(true)} disabled={!enabled || !name || busy || !Number.isInteger(timeout) || timeout < 1 || timeout > 600}
          data-testid="chatplan-authorize">{isConnected && !status?.needs_login
            ? (ru ? 'Разрешить использование коллегами' : 'Allow colleagues to use this account') : t('chatplan.authorize')}</Button>
      )}
      <Dialog open={step.kind === 'idle' && confirmLogin} onClose={dismissConsent} title={t('chatplan.authorize')}>
          {upgrade ? <p>{ru
            ? 'Внутренние коллеги с назначенной моделью смогут расходовать лимит этой подписки во всех проектах, где у них есть доступ. Права участников сохранятся.'
            : 'Internal colleagues assigned this model can use your subscription quota in projects they can access. Memberships stay unchanged.'}</p> : <p>{ru
            ? 'На странице подтверждения вы увидите Codex CLI. Вводите только код, полученный вами в AppTrek. После входа назначенные внутренние коллеги смогут расходовать лимит вашей подписки во всех доступных им проектах. Вход заменит прежний способ подключения.'
            : 'The confirmation page identifies Codex CLI. Only enter the code you requested here. Assigned internal colleagues can use your subscription quota across their permitted projects. Signing in replaces the previous connection method.'}</p>}
          <label className="pm-chatplan-consent">
            <input type="checkbox" checked={consent} disabled={busy} onChange={(e) => setConsent(e.target.checked)} />
            <span>{t('chatplan.consent')}</span>
          </label>
          {step.kind === 'idle' && <Button data-testid="chatplan-start" disabled={!enabled || !consent || busy} onClick={upgrade ? () => void confirmScope() : start}>
            {upgrade ? (ru ? 'Подтвердить' : 'Confirm') : ru ? 'Получить код' : 'Get code'}
          </Button>}
          <Button onClick={dismissConsent}>{t('common.cancel')}</Button>
      </Dialog>

      {step.kind === 'waiting' && (
        <div className="pm-chatplan-waiting" data-testid="chatplan-waiting">
          {step.state === 'pending' && step.attempt.user_code && (
            <>
              <p className="muted">{t('chatplan.codeHint')}</p>
              <p className="pm-chatplan-code" data-testid="chatplan-code">
                {step.attempt.user_code}
                <Button onClick={() => copyCode(step.attempt.user_code)} data-testid="chatplan-copy"
                  aria-label={t('chatplan.copyCode')} title={t('chatplan.copyCode')}>
                  {copied ? t('chatplan.copied') : <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M5 16H3V3h13v2"/></svg>}
                </Button>
              </p>
              <div className="log-tools">
                <a
                  className="btn primary"
                  href={step.attempt.verification_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="chatplan-open"
                >
                  {t('chatplan.openPage')}
                </a>
              </div>
              <p className="muted" role="status" data-testid="chatplan-countdown">
                {t('chatplan.pending')} · {formatCountdown(step.attempt.remaining)}
              </p>
            </>
          )}
          {step.state === 'authorized' && (
            <p className="muted" role="status" data-testid="chatplan-approved">
              {t('chatplan.approved')}
            </p>
          )}
          <div className="log-tools">
            <Button
              disabled={busy || step.state === 'authorized'}
              onClick={() => void cancelLogin(step.attempt.operation_id)}
              data-testid="chatplan-cancel"
            >
              {t('chatplan.cancel')}
            </Button>
            {busy && <span role="status">{t('chatplan.waiting')}</span>}
          </div>
        </div>
      )}

      {step.kind === 'ended' && (
        <div role="alert" className="pm-chatplan-ended" data-testid="chatplan-ended">
          <p className="log-error">
            {step.state === 'denied'
              ? t('chatplan.denied')
              : step.state === 'expired'
                ? t('chatplan.expired')
                : explain(step.error ?? 'chatgpt_auth', ru)}
            {step.state === 'failed' && step.error ? ` · ${step.error}` : ''}
          </p>
          <div className="log-tools">
            <Button
              variant="primary"
              disabled={!enabled || !consent || busy}
              onClick={start}
              data-testid="chatplan-retry"
            >
              {t('chatplan.retry')}
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={() => void disconnect()}
        title={t('chatplan.disconnectTitle')}
        description={t('chatplan.disconnectText')}
        confirmLabel={t('chatplan.disconnectConfirm')}
        cancelLabel={t('common.cancel')}
        danger
      />
    </div>
  );
}
