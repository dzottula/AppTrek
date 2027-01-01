import { useState } from 'react';
import { describeApiError } from '../api/errors';
import type { Submission, Task } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { copyChatText } from '../shared/chat/AppTrekChat';
import { ErrorBanner } from './ErrorBanner';
import { MarkdownView } from './MarkdownView';

export function TaskResultDecision({ task, item, canAccept, nameFor, reload }: {
  task: Task;
  item: Submission;
  canAccept: boolean;
  nameFor: (id: string) => string;
  reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const [reason, setReason] = useState('');
  const [limitations, setLimitations] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const reviewer = item.assigned_reviewer_id ?? task.team?.reviewer;
  const review = item.reviews?.find(row => row.verdict === 'approve' &&
    (!reviewer || row.reviewer_participant_id === reviewer));
  const hasDecision = item.acceptance?.some(decision => !decision.invalidated_at);

  async function copyReview() {
    setError(null);
    setCopied(false);
    try {
      const pack = await client.getReviewPackage(task.id, item.id);
      if (await copyChatText(pack.markdown)) setCopied(true);
      else setError(t('mgt02.copyFailed'));
    } catch (issue) {
      setError(describeApiError(issue, t).message);
    }
  }

  async function accept() {
    if (!review || !reason.trim() || pending) return;
    setPending(true);
    setError(null);
    try {
      await client.acceptTaskResult(task.id, {
        expected_version: task.version, submission_id: item.id, review_id: review.id,
        reason: reason.trim(), limitations: limitations.trim() || undefined,
      });
      await reload();
    } catch (issue) {
      setError(describeApiError(issue, t).message);
    } finally {
      setPending(false);
    }
  }

  return <>
    <ErrorBanner message={error} />
    {item.assigned_reviewer_id && <p>{t('task.reviewer')} · {nameFor(item.assigned_reviewer_id)}</p>}
    {item.assigned_reviewer_id && <button className="button" type="button" onClick={() => void copyReview()}>{t('mgt03.copyReviewPackage')}</button>}
    {copied && <span role="status">{t('mgt02.copied')}</span>}
    {item.reviews?.map(row => <div key={row.id} className="card">
      <strong>{t(`mgt03.review.${row.verdict}`)} · {nameFor(row.reviewer_participant_id)}</strong>
      {row.comment && <MarkdownView source={row.comment} />}
    </div>)}
    {item.rework?.map((row, index) => <div key={index} className="card">
      <strong>{row.criterion}</strong>
      <MarkdownView source={row.basis} />
      <p>{t('mgt03.expectedCorrection')} · {row.expected}</p>
      <p>{t('mgt03.recheck')} · {row.verification}</p>
    </div>)}
    {item.acceptance?.map(decision => <div key={decision.id} className="card">
      <strong>{t(decision.invalidated_at ? 'mgt03.previousAcceptance' : 'mgt03.accepted')} · {nameFor(decision.approver_participant_id)}</strong>
      {decision.created_at && <p className="muted">{new Date(decision.created_at).toLocaleString()}</p>}
      {decision.comment && <MarkdownView source={decision.comment} />}
      {decision.subject_snapshot?.limitations && <p>{t('mgt03.remainingLimitations')} · {decision.subject_snapshot.limitations}</p>}
    </div>)}
    {canAccept && review && !hasDecision && <details>
      <summary>{t('mgt03.acceptResult')}</summary>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void accept(); }}>
        <label>{t('mgt03.acceptanceReason')}<textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={4000} required /></label>
        <label>{t('mgt03.remainingLimitations')}<textarea value={limitations} onChange={(event) => setLimitations(event.target.value)} maxLength={4000} /></label>
        <button type="submit" className="button primary" disabled={!reason.trim() || pending}>{t('mgt03.acceptResult')}</button>
      </form>
    </details>}
  </>;
}
