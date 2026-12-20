import { useState } from 'react';
import { describeApiError } from '../api/errors';
import type { SpecRevision, Submission, SubmissionComparison } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { ErrorBanner } from './ErrorBanner';

export function SubmissionFacts({ item, revisions, executor, onCi }: {
  onCi?: (key: string) => Promise<void>;
  item: Submission;
  revisions: SpecRevision[];
  executor: string | null;
}) {
  const { t } = useI18n();
  const api = useApiClient();
  const [facts, setFacts] = useState<SubmissionComparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const spec = revisions.find((rev) => rev.id === item.spec_revision_id);
  const head = item.payload?.head_sha || item.payload?.head;
  const evidence = item.evidence?.filter((e) => e.submission_id === item.id);
  const replaced = new Set(evidence?.map((e) => e.supersedes_id));

  async function verify(key: string) {
    if (!onCi) return;
    setError(null);
    setBusy(true);
    setFacts(null);
    try {
      await onCi(key);
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setBusy(false);
    }
  }

  async function compare() {
    setBusy(true);
    setError(null);
    setFacts(null);
    try {
      const result = await api.compareSubmission(item.task_id, item.id);
      if (result.submission_id === item.id && typeof head === 'string' &&
          result.head_sha === head.toLowerCase() && result.compare.ok) {
        setFacts(result);
      } else {
        setError(t('facts.unconfirmed'));
      }
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack" style={{ overflowWrap: 'anywhere' }}>
      <div className="muted">
        {t('task.specRevisionN')} {spec ? '#' + spec.number : item.spec_revision_id}
        {executor && <> · {t('facts.executor')} {executor}</>}
      </div>
      {spec && spec.number < revisions[0].number && (
        <span className="chip chip-warn">{t('facts.older')}</span>
      )}
      {evidence && (
        <details>
          <summary>{t('task.evidence')} ({evidence.length})</summary>
          {evidence.map((entry) => (
            <div className="spec-item" key={entry.id}>
              <strong>{spec?.criteria?.find((c) => c.key === entry.criterion)?.title
                ?? entry.criterion ?? entry.kind}</strong>
              <div>{t(`facts.${entry.status}`)} · {entry.source_kind} · {
                t(entry.verified_by_server ? 'facts.verified' : 'facts.reported')
              } {replaced.has(entry.id) && t('facts.replaced')}</div>
              <pre className="spec-body">{entry.uri_or_text}</pre>
            </div>
          ))}
        </details>
      )}
      {item.repository_snapshot && (
        <div>
          {t('facts.originalBase')} · {item.repository_snapshot.owner}/{item.repository_snapshot.name}
          <div><code>{item.repository_snapshot.base_sha}</code></div>
          {facts && facts.base_sha !== item.repository_snapshot.base_sha &&
            <span className="chip chip-warn">{t('facts.drift')}</span>}
        </div>
      )}
      {typeof head === 'string' && (
        <>
          <code>HEAD {head}</code>
          {/^[a-f0-9]{40}$/i.test(head) ? (
            <div className="form-actions">
              <button type="button" className="button" disabled={busy} onClick={compare}>
                {busy ? t('common.loading') : t('facts.compare')}
              </button>
              {onCi && spec?.id === revisions[0]?.id && spec?.criteria
                ?.filter((row) => row.evidence_kind === 'ci')
                .map((row) => (
                  <button type="button" className="button" disabled={busy} key={row.key}
                    onClick={() => verify(row.key)}>
                    {t('facts.recordCi')} · {row.title}
                  </button>
                ))}
            </div>
          ) : <p className="hint">{t('facts.fullSha')}</p>}
        </>
      )}
      <ErrorBanner message={error} />
      {facts && (
        <div className="spec-item">
          <div>{t('facts.base')} · {facts.base_branch}</div>
          <code>{facts.base_sha}</code>
          <p>CI · {t(`git.checks.${facts.checks.state}`)} {facts.checks.failed_names.join(', ')}</p>
          <details>
            <summary>{t('git.filesChanged')} · {facts.compare.files_changed}</summary>
            {facts.compare.files.map((file) => <div key={file}><code>{file}</code></div>)}
          </details>
          {facts.compare.truncated && <p className="hint">{t('facts.truncated')}</p>}
          {facts.url?.startsWith('https://github.com/') && (
            <a className="link" href={facts.url} target="_blank" rel="noopener noreferrer">
              {t('facts.open')}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
