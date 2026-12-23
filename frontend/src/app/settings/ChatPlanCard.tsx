import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  chatPlanRequest,
  type ChatPlanActionResult,
  type ChatPlanLoginState,
  type ChatPlanModelsResponse,
  type ChatPlanPollResponse,
  type ChatPlanStartResponse,
  type ChatPlanStatus,
} from '../../api/client';
import type { ModelConfigCheckResult } from '../../api/types';
import { useAuth } from '../../auth/AuthProvider';
import { useProjects } from '../ProjectsProvider';
import { useI18n } from '../../i18n';
import { explain } from '../../pages/logReasons';
import { Button, ConfirmDialog } from '../../shared/ui';

/** Default page when the server response is not yet known. */
export const CHATGPT_DEVICE_PAGE = 'https://auth.openai.com/codex/device';

/** Key of the unfinished device login kept for a project (session-scoped). */
export function operationStorageKey(projectId: string): string {
  return `chatgpt_op:${projectId}`;
}

function readOperation(projectId: string): string | null {
  try {
    return sessionStorage.getItem(operationStorageKey(projectId));
  } catch {
    return null;
  }
}

function writeOperation(projectId: string, operationId: string | null): void {
  try {
    if (operationId) {
      sessionStorage.setItem(operationStorageKey(projectId), operationId);
    } else {
      sessionStorage.removeItem(operationStorageKey(projectId));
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
  /** Fixed project (existing provider card): the project picker is hidden. */
  projectId?: string;
  /** Provider name handed to `select`; the server keeps or renames it. */
  name: string;
  /** True while a login attempt or saved binding owns the form (blocks edits). */
  lock: (value: boolean) => void;
  onSaved: () => Promise<void>;
  /** Provider master switch for the chatgpt_plan provider (pause keeps auth). */
  providerEnabled?: boolean;
  onProviderEnabledChange?: (next: boolean) => void;
  providerTogglePending?: boolean;
  /** Last saved model check on the page, if any (availability of the model). */
  modelCheck?: Pick<ModelConfigCheckResult, 'ok' | 'error_code'> | null;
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
      kind: 'models';
      attempt: Attempt;
      models: string[];
      names: Record<string, string>;
      model: string;
    }
  | {
      kind: 'ended';
      state: Exclude<ChatPlanLoginState, 'pending' | 'authorized' | 'cancelled'>;
      error?: string | null;
    };

export function ChatPlanFields(props: ChatPlanFieldsProps) {
  const { lang } = useI18n();
  const { session } = useAuth();
  const { projects } = useProjects();
  const [id, setId] = useState('');
  const owned = projects.filter(
    (p) => p.owner_participant_id === session?.participant.id && !p.archived,
  );
  const project = props.projectId
    ? owned.find((p) => p.id === props.projectId)
    : owned.find((p) => p.id === id) ?? owned[0];
  return (
    <div className="pm-field pm-chatplan">
      {project && !props.projectId && (
        <select
          aria-label={lang === 'ru' ? 'Проект ChatGPT' : 'ChatGPT project'}
          value={project.id}
          onChange={(e) => setId(e.target.value)}
        >
          {owned.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}
      {project ? (
        <Connection {...props} key={project.id} project={project.id} />
      ) : (
        <p className="muted">
          {lang === 'ru'
            ? 'Нужен собственный проект с участником @codex.'
            : 'Requires a project you own with @codex.'}
        </p>
      )}
    </div>
  );
}

function Connection({
  project,
  projectId,
  lock,
  name,
  onSaved,
  providerEnabled,
  onProviderEnabledChange,
  providerTogglePending,
  modelCheck,
}: ChatPlanFieldsProps & { project: string }) {
  const { t, lang } = useI18n();
  const ru = lang === 'ru';
  const { projects } = useProjects();
  const [status, setStatus] = useState<ChatPlanStatus>();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<'' | 'revocation_pending'>('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shownHere, setShownHere] = useState(false);

  const operationRef = useRef<string | null>(readOperation(project));
  const aliveRef = useRef(true);
  const pollTimer = useRef<number | null>(null);
  const tickTimer = useRef<number | null>(null);

  useEffect(() => {
    lock(
      Boolean(
        (projectId && status?.connected) ||
          shownHere ||
          step.kind === 'waiting' ||
          step.kind === 'models',
      ),
    );
    return () => lock(false);
  }, [projectId, shownHere, step.kind, status?.connected, lock]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof ApiError ? e.reason_code : 'network_error');
  }, []);

  const refresh = useCallback(async () => {
    const next = await chatPlanRequest<ChatPlanStatus>(project, 'status');
    if (aliveRef.current) setStatus(next);
  }, [project]);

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
    writeOperation(project, null);
  }, [project]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh().catch(fail);
    return () => {
      aliveRef.current = false;
      stopTimers();
    };
  }, [refresh, fail, stopTimers]);

  const loadModels = useCallback(
    async (operationId: string, remaining = 0) => {
      setBusy(true);
      setError('');
      try {
        const catalog = await chatPlanRequest<ChatPlanModelsResponse>(
          project,
          'models',
          undefined,
          operationId,
        );
        if (!aliveRef.current) return;
        setStep({
          kind: 'models',
          attempt: {
            operation_id: operationId,
            user_code: '',
            verification_url: CHATGPT_DEVICE_PAGE,
            interval: 2,
            remaining,
          },
          models: catalog.models,
          names: catalog.names ?? {},
          model: catalog.models[0] ?? '',
        });
      } catch (e) {
        clearOperation();
        setStep({
          kind: 'ended',
          state: 'failed',
          error: e instanceof ApiError ? e.reason_code : 'network_error',
        });
      } finally {
        setBusy(false);
      }
    },
    [clearOperation, project],
  );

  const runPoll = useCallback(
    (operationId: string) => {
      stopTimers();
      const pollOnce = async () => {
        try {
          const reply = await chatPlanRequest<ChatPlanPollResponse>(project, 'poll', {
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
            await loadModels(operationId, reply.remaining_s);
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
    [clearOperation, loadModels, project, stopTimers],
  );

  // Resume an unfinished attempt after a reload: the operation id lives in
  // sessionStorage under the project key and the server answers its state.
  useEffect(() => {
    const saved = operationRef.current;
    if (!saved) return;
    let cancelled = false;
    void (async () => {
      try {
        const reply = await chatPlanRequest<ChatPlanPollResponse>(project, 'poll', {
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
          await loadModels(saved, reply.remaining_s);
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
  }, [project]);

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
    setError('');
    setNotice('');
    setBusy(true);
    void (async () => {
      try {
        const started = await chatPlanRequest<ChatPlanStartResponse>(project, 'start', {
          consent: true,
        });
        if (!aliveRef.current) return;
        operationRef.current = started.operation_id;
        writeOperation(project, started.operation_id);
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
        const result = await chatPlanRequest<ChatPlanActionResult>(project, 'cancel', {
          operation_id: operationId,
        });
        if (result.revocation_pending) setNotice('revocation_pending');
      } catch {
        // Отмена — локальное действие: исходное состояние показываем всегда.
      }
      setStep({ kind: 'idle' });
      setCopied(false);
    },
    [clearOperation, project, stopTimers],
  );

  async function assign(operationId: string, model: string) {
    await perform(async () => {
      await chatPlanRequest(project, 'select', {
        operation_id: operationId,
        model_id: model,
        name,
        revision: status?.revision ?? null,
        participant_id: status?.participant_id ?? null,
        consent: true,
      });
      clearOperation();
      setStep({ kind: 'idle' });
      setConsent(false);
      setShownHere(true);
      await refresh();
      await onSaved();
    });
  }

  async function disconnect() {
    setConfirmDisconnect(false);
    await perform(async () => {
      const result = await chatPlanRequest<ChatPlanActionResult>(project, 'disconnect');
      stopTimers();
      clearOperation();
      setStep({ kind: 'idle' });
      setConsent(false);
      setShownHere(false);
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

  if (status?.provider_id && !projectId && !shownHere && step.kind === 'idle' && !status.connected) {
    return (
      <p className="muted">
        {ru
          ? 'Для этого проекта откройте существующее подключение ChatGPT.'
          : 'Open the existing ChatGPT connection for this project.'}
      </p>
    );
  }

  const blockedReason =
    error ||
    status?.reason ||
    (status && status.enabled && !status.participant_id ? 'codex_missing' : '');

  const isConnected = Boolean(status?.connected);
  const active = providerEnabled ?? true;
  const availabilityCheck = modelCheck ?? null;
  const availabilityText = availabilityCheck
    ? availabilityCheck.ok
      ? t('chatplan.availabilityChecked')
      : `${t('chatplan.availabilityFailed')}: ${explain(
          availabilityCheck.error_code ?? 'provider_error',
          ru,
        )}`
    : isConnected && status?.model
      ? t('chatplan.availabilityNotChecked')
      : t('chatplan.availabilityNone');
  const projectName = projects.find((p) => p.id === project)?.name ?? project;

  return (
    <div className="pm-chatplan-fields">
      {status ? (
        <div className="pm-chatplan-status">
          <p className="pm-chatplan-line">
            <b>{t('chatplan.authorization')}:</b>{' '}
            <span
              className={`pm-status-pill ${isConnected ? 'good' : ''}`}
              data-testid="chatplan-auth-state"
            >
              <i aria-hidden="true" />
              {isConnected ? t('chatplan.authDone') : t('chatplan.authNone')}
            </span>
          </p>
          {isConnected && (
            <>
              <dl className="pm-chatplan-details" data-testid="chatplan-details">
                <dt>{t('chatplan.account')}</dt>
                <dd>
                  {status.account_email ?? '—'}
                  {status.plan_type ? <span className="chip">{status.plan_type}</span> : null}
                </dd>
                <dt>{t('chatplan.project')}</dt>
                <dd>{projectName}</dd>
                <dt>{t('chatplan.colleague')}</dt>
                <dd>@codex</dd>
                <dt>{t('chatplan.model')}</dt>
                <dd>{status.model ?? '—'}</dd>
              </dl>
              <p className="pm-chatplan-line">
                <b>{t('chatplan.providerActive')}:</b>{' '}
                <span
                  className={`pm-status-pill ${active ? 'good' : ''}`}
                  data-testid="chatplan-provider-state"
                >
                  <i aria-hidden="true" />
                  {active ? t('chatplan.providerOn') : t('chatplan.providerOff')}
                </span>
              </p>
              <p className="pm-chatplan-line">
                <b>{t('chatplan.availability')}:</b>{' '}
                <span
                  className={`pm-status-pill ${
                    availabilityCheck ? (availabilityCheck.ok ? 'good' : 'bad') : 'wait'
                  }`}
                  data-testid="chatplan-model-state"
                >
                  <i aria-hidden="true" />
                  {availabilityText}
                </span>
              </p>
            </>
          )}
        </div>
      ) : null}

      {blockedReason && (
        <p role="alert" className="log-error">
          {explain(blockedReason, ru)} · {blockedReason}
        </p>
      )}
      {blockedReason === 'codex_missing' && (
        <Link className="link" to={'/projects/' + project + '/team'}>
          {t('chatplan.projectTeam')}
        </Link>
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

      {/* Consent is asked at connection time; status is visible without it. */}
      {status?.enabled && status.participant_id && !isConnected && step.kind === 'idle' && (
        <>
          <label className="pm-chatplan-consent">
            <input
              type="checkbox"
              checked={consent}
              disabled={busy}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>{t('chatplan.consent')}</span>
          </label>
          <div className="log-tools">
            <Button
              variant="primary"
              disabled={!consent || busy}
              onClick={start}
              data-testid="chatplan-start"
            >
              {t('chatplan.authorize')}
            </Button>
            {busy && <span role="status">{t('chatplan.waiting')}</span>}
          </div>
        </>
      )}

      {step.kind === 'waiting' && (
        <div className="pm-chatplan-waiting" data-testid="chatplan-waiting">
          {step.state === 'pending' && step.attempt.user_code && (
            <>
              <p className="muted">{t('chatplan.codeHint')}</p>
              <p className="pm-chatplan-code" data-testid="chatplan-code">
                {step.attempt.user_code}
              </p>
              <div className="log-tools">
                <Button
                  onClick={() => copyCode(step.attempt.user_code)}
                  data-testid="chatplan-copy"
                >
                  {copied ? t('chatplan.copied') : t('chatplan.copyCode')}
                </Button>
                <a
                  className="btn"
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
              disabled={busy}
              onClick={() => void cancelLogin(step.attempt.operation_id)}
              data-testid="chatplan-cancel"
            >
              {t('chatplan.cancel')}
            </Button>
            {busy && <span role="status">{t('chatplan.waiting')}</span>}
          </div>
        </div>
      )}

      {step.kind === 'models' && (
        <div className="pm-chatplan-models" data-testid="chatplan-models">
          <p className="muted">{t('chatplan.pickModel')}</p>
          {step.models.length === 0 ? (
            <p role="alert" className="log-error">
              {explain('chatgpt_no_models', ru)}
            </p>
          ) : (
            <>
              <label htmlFor="chatplan-model-select">{t('chatplan.model')}</label>
              <select
                id="chatplan-model-select"
                value={step.model}
                onChange={(e) =>
                  setStep((s) =>
                    s.kind === 'models' ? { ...s, model: e.target.value } : s,
                  )
                }
              >
                {step.models.map((m) => (
                  <option key={m} value={m}>
                    {step.names[m] ?? m}
                  </option>
                ))}
              </select>
              <div className="log-tools">
                <Button
                  variant="primary"
                  disabled={!step.model || busy}
                  onClick={() => void assign(step.attempt.operation_id, step.model)}
                  data-testid="chatplan-assign"
                >
                  {t('chatplan.assign')}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => void cancelLogin(step.attempt.operation_id)}
                >
                  {t('chatplan.cancel')}
                </Button>
              </div>
            </>
          )}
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
              disabled={!consent || busy}
              onClick={start}
              data-testid="chatplan-retry"
            >
              {t('chatplan.retry')}
            </Button>
          </div>
        </div>
      )}

      {isConnected && step.kind === 'idle' && (
        <>
          <label className="pm-chatplan-consent">
            <input
              type="checkbox"
              checked={consent}
              disabled={busy}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>{t('chatplan.consent')}</span>
          </label>
          <div className="log-tools">
            <Button
              disabled={busy || !status?.enabled || !consent}
              onClick={start}
              title={consent ? undefined : t('chatplan.consentRequired')}
              data-testid="chatplan-relogin"
            >
              {t('chatplan.retry')}
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => setConfirmDisconnect(true)}
              data-testid="chatplan-disconnect"
            >
              {t('chatplan.disconnect')}
            </Button>
            <Link className="link" to={'/projects/' + project + '/discussions'}>
              {t('chatplan.toDiscussions')}
            </Link>
          </div>
        </>
      )}

      {isConnected && onProviderEnabledChange && (
        <div className="pm-master-switch">
          <div>
            <b>{t('chatplan.providerActive')}</b>
            <small>{t('chatplan.providerPauseHelp')}</small>
          </div>
          <label className="pm-activity-switch">
            <input
              type="checkbox"
              role="switch"
              aria-label={t('chatplan.providerActiveAria')}
              data-testid="chatplan-provider-switch"
              checked={providerEnabled ?? true}
              disabled={providerTogglePending}
              onChange={(e) => onProviderEnabledChange(e.target.checked)}
            />
            <span className="pm-switch-track" aria-hidden="true" />
          </label>
        </div>
      )}

      {isConnected && step.kind === 'idle' && (
        <p className="muted">{t('chatplan.usageHint')}</p>
      )}

      <div className="log-tools">
        <Link className="link" to={'/logs?tab=auth&project=' + project}>
          {t('chatplan.diagnostics')}
        </Link>
      </div>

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
