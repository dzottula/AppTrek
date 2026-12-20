import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import type {
  ChecksSource,
  ChecksState,
  GitVerifyResult,
  Publication,
  RepositoryBinding,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { ErrorBanner } from './ErrorBanner';

const CHECK_LABEL: Record<ChecksState, TranslationKey> = {
  success: 'git.checks.success',
  failure: 'git.checks.failure',
  pending: 'git.checks.pending',
  unknown: 'git.checks.unknown',
  passed: 'git.checks.passed',
  failed: 'git.checks.failed',
  absent: 'git.checks.absent',
};

const SOURCE_LABEL: Record<ChecksSource, TranslationKey> = {
  checks: 'git.source.checks',
  actions: 'git.source.actions',
};

const REASON_LABEL: Record<string, TranslationKey> = {
  publication_required: 'git.publicationRequired',
  publication_not_observed: 'git.notObserved',
  rebase_required: 'git.rebaseRequired',
  checks_failed: 'git.checksFailed',
};

const PUB_STATE_LABEL: Record<string, TranslationKey> = {
  confirmed: 'git.pubState.confirmed',
  claimed: 'git.pubState.claimed',
  pending: 'git.pubState.pending',
  needs_attention: 'git.pubState.needs_attention',
  reconcile_failed: 'git.pubState.reconcile_failed',
};

const PUB_STATE_CLASS: Record<string, string> = {
  confirmed: 'chip-confirmed',
  claimed: 'chip-neutral',
  pending: 'chip-pending',
  needs_attention: 'chip-warn',
  reconcile_failed: 'chip-warn',
};

/**
 * Компактный блок «Git и публикация» (CR-12): по умолчанию видно состояние
 * публикации и проверок; технические формы (verify SHA, merged SHA/manual
 * reason, recheck) скрыты в раскрываемом расширенном режиме. Для проекта
 * без связанного Git и без публикации блок не монтируется. Publication,
 * проверка SHA, provenance, reconciliation, CI и ручной путь сохранены.
 */
export function GitPanel({
  taskId,
  projectId,
}: {
  taskId: string;
  projectId: string;
}) {
  const { t } = useI18n();
  const client = useApiClient();

  const [binding, setBinding] = useState<RepositoryBinding | null>(null);
  const [gitChecked, setGitChecked] = useState(false);
  const [publication, setPublication] = useState<Publication | null>(null);
  const [sha, setSha] = useState('');
  const [mergedSha, setMergedSha] = useState('');
  const [manual, setManual] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [verify, setVerify] = useState<GitVerifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [manualReason, setManualReason] = useState('');
  const [recheckReason, setRecheckReason] = useState('');
  const [rechecking, setRechecking] = useState(false);
  const [rechecked, setRechecked] = useState(false);

  const loadPublication = useCallback(async () => {
    try {
      setPublication(await client.getPublication(taskId));
    } catch {
      setPublication(null);
    }
  }, [client, taskId]);

  const load = useCallback(async () => {
    // Смена задачи/проекта сбрасывает технические формы и состояние.
    setSha('');
    setMergedSha('');
    setManual(false);
    setManualReason('');
    setRecheckReason('');
    setVerify(null);
    setError(null);
    setReason(null);
    setGitChecked(false);
    setBinding(null);
    try {
      const repo = await client.getRepository(projectId);
      setBinding(repo);
    } catch {
      // Отказ чтения привязки не скрывает публикацию: показываем честно.
      setBinding(null);
    }
    setGitChecked(true);
    await loadPublication();
  }, [client, projectId, taskId, loadPublication]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onVerify(event: FormEvent) {
    event.preventDefault();
    setVerifying(true);
    setError(null);
    setReason(null);
    try {
      const result = await client.verifyGit(projectId, {
        sha: sha.trim() || undefined,
      });
      setVerify(result);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  }

  async function onConfirm(event: FormEvent) {
    event.preventDefault();
    setConfirming(true);
    setError(null);
    setReason(null);
    setConfirmed(false);
    try {
      await client.confirmPublication(taskId, {
        merged_sha: mergedSha.trim(),
        manual,
        reason: manual ? manualReason.trim() : null,
      });
      setConfirmed(true);
      setMergedSha('');
      await loadPublication();
    } catch (err) {
      if (err instanceof ApiError) {
        const key = REASON_LABEL[err.reason_code];
        setReason(key ? t(key) : err.message);
      } else {
        setError(String(err));
      }
    } finally {
      setConfirming(false);
    }
  }

  async function onRecheck(event: FormEvent) {
    event.preventDefault();
    setRechecking(true);
    setError(null);
    setReason(null);
    setRechecked(false);
    try {
      await client.recheckPublication(taskId, {
        reason: recheckReason.trim(),
      });
      setRechecked(true);
      setRecheckReason('');
      await loadPublication();
    } catch (err) {
      if (err instanceof ApiError) {
        const key = REASON_LABEL[err.reason_code];
        setReason(key ? t(key) : err.message);
      } else {
        setError(String(err));
      }
    } finally {
      setRechecking(false);
    }
  }

  // Проект без связанного Git и без публикации: блок не нужен (CR-12).
  if (!gitChecked) {
    return null;
  }
  if (binding === null && !publication) {
    return null;
  }

  const publicationExists = Boolean(publication && publication.id);

  return (
    <section className="card">
      <h3>{t('git.title')}</h3>
      <ErrorBanner message={error} />
      {reason ? <div className="notice">{reason}</div> : null}

      <div className="chips">
        <strong>{t('git.current')}:</strong>
        {publicationExists ? (
          <>
            <span className="chip">{publication!.merged_sha}</span>
            <span className="chip">{publication!.method}</span>
            <span
              className={`chip${
                PUB_STATE_CLASS[publication!.state ?? '']
                  ? ` ${PUB_STATE_CLASS[publication!.state ?? '']}`
                  : ''
              }`}
              data-testid="git-pub-state"
              title={
                publication!.state === 'claimed'
                  ? t('git.pubState.claimedHint')
                  : undefined
              }
            >
              {t('git.state')}:{' '}
              {PUB_STATE_LABEL[publication!.state ?? '']
                ? t(PUB_STATE_LABEL[publication!.state ?? ''])
                : (publication!.state ?? '')}
            </span>
            <span className="chip">
              {t('git.checks')}:{' '}
              {t(CHECK_LABEL[publication!.checks_state ?? 'unknown'])}
            </span>
            {publication!.reason ? (
              <span className="chip">
                {t('git.publicationReason')}: {publication!.reason}
              </span>
            ) : null}
          </>
        ) : (
          <span className="muted">{t('git.none')}</span>
        )}
      </div>

      <details className="git-advanced">
        <summary>{t('git.advanced')}</summary>
        <p className="hint">{t('git.advancedHint')}</p>

        <form className="form" onSubmit={onVerify}>
          <label className="field">
            <span>{t('git.sha')}</span>
            <input
              value={sha}
              onChange={(event) => setSha(event.target.value)}
              maxLength={255}
              placeholder="main"
            />
          </label>
          <button type="submit" className="button" disabled={verifying}>
            {verifying ? t('common.saving') : t('git.verify')}
          </button>
        </form>

        {verify ? (
          <dl className="meta-grid">
            <div>
              <dt>{t('git.contained')}</dt>
              <dd>
                {verify.verify.contained_in_base
                  ? t('git.contained.yes')
                  : t('git.contained.no')}
              </dd>
            </div>
            <div>
              <dt>{t('git.checks')}</dt>
              <dd>
                {t(CHECK_LABEL[verify.checks.state])}
                {verify.checks.source
                  ? ` (${t(SOURCE_LABEL[verify.checks.source])})`
                  : null}
              </dd>
            </div>
            <div>
              <dt>{t('git.protection')}</dt>
              <dd>
                {verify.protection.weak_protection
                  ? t('git.protection.weak')
                  : t('git.protection.strong')}
              </dd>
            </div>
            <div>
              <dt>{t('git.filesChanged')}</dt>
              <dd>{verify.compare.files_changed}</dd>
            </div>
            {verify.verify.rebase_required ? (
              <div>
                <dt>{t('git.rebase')}</dt>
                <dd>{t('git.rebase')}</dd>
              </div>
            ) : null}
            {verify.verify.base_drift ? (
              <div>
                <dt>{t('git.baseDrift')}</dt>
                <dd>{t('git.baseDrift')}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}

        <form className="form" onSubmit={onConfirm}>
          <label className="field">
            <span>{t('git.mergedSha')}</span>
            <input
              value={mergedSha}
              onChange={(event) => setMergedSha(event.target.value)}
              maxLength={64}
              required
            />
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={manual}
              onChange={(event) => setManual(event.target.checked)}
            />
            <span>{t('git.manual')}</span>
          </label>
          <span className="muted">{t('git.manualHint')}</span>
          {manual ? (
            <label className="field">
              <span>{t('git.manualReason')}</span>
              <input
                value={manualReason}
                onChange={(event) => setManualReason(event.target.value)}
                minLength={10}
                maxLength={2000}
                required
              />
            </label>
          ) : null}
          <button
            type="submit"
            className="button primary"
            disabled={
              confirming ||
              !mergedSha.trim() ||
              (manual && manualReason.trim().length < 10)
            }
          >
            {confirming ? t('common.saving') : t('git.confirm')}
          </button>
        </form>
        {confirmed ? <div className="notice">{t('git.confirmed')}</div> : null}

        {publicationExists && publication!.state !== 'confirmed' ? (
          <form className="form" onSubmit={onRecheck}>
            <label className="field">
              <span>{t('git.recheckReason')}</span>
              <input
                value={recheckReason}
                onChange={(event) => setRecheckReason(event.target.value)}
                minLength={10}
                maxLength={2000}
                required
              />
            </label>
            <button
              type="submit"
              className="button"
              disabled={rechecking || recheckReason.trim().length < 10}
            >
              {rechecking ? t('common.saving') : t('git.recheck')}
            </button>
          </form>
        ) : null}
        {rechecked ? <div className="notice">{t('git.rechecked')}</div> : null}
      </details>
    </section>
  );
}
