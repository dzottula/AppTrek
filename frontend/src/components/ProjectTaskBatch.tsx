import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { managementChat } from '../api/client';
import type { TaskBatch } from '../api/types';
import { useI18n } from '../i18n';
import { useManagementUpdates } from '../realtime/EventStreamProvider';

type Props = {
  projectId: string;
  revisionId: string;
  progressVersion: number;
  owner: boolean;
  canPrepare: boolean;
};

export function ProjectTaskBatch({ projectId, revisionId, progressVersion, owner, canPrepare }: Props) {
  const { t } = useI18n();
  const [batch, setBatch] = useState<TaskBatch | null>(null);
  const [reason, setReason] = useState('');
  const [response, setResponse] = useState('');
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const reads = useRef(0);
  const pollRef = useRef<() => void>(() => {});
  useManagementUpdates(projectId, () => pollRef.current());

  useEffect(() => {
    let live = true;
    async function refresh() {
      if (busy.current) return;
      const read = ++reads.current;
      try {
        const next = await managementChat.latestBatch(projectId);
        if (live && read === reads.current && !busy.current) setBatch(next);
      } catch {
        if (live && read === reads.current && !busy.current) setBatch(null);
      }
    }
    pollRef.current = () => void refresh();
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { live = false; pollRef.current = () => {}; window.clearInterval(timer); };
  }, [projectId]);

  async function send(operation: () => Promise<TaskBatch>) {
    if (busy.current) return;
    busy.current = true;
    ++reads.current;
    setError(false);
    setPending(true);
    try {
      setBatch(await operation());
      setResponse('');
      setReason('');
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const open = batch?.state === 'preparing' || batch?.state === 'proposed';
  const conflicts = batch?.proposal?.conflicts ?? {};
  const labels: Record<string, Parameters<typeof t>[0]> = {
    create: 'mgbatch.create', link: 'mgbatch.link', keep: 'mgbatch.keep', conflict: 'mgbatch.conflict',
    preparing: 'mgbatch.preparing', proposed: 'mgbatch.proposed', applied: 'mgbatch.applied',
    cancelled: 'mgbatch.cancelled', rejected: 'mgbatch.rejected', stale: 'mgbatch.stale', blocked: 'mgbatch.conflict',
  };
  return <section className="card stack" aria-label={t('mgbatch.title')}>
    <h3>{t('mgbatch.title')}</h3>
    {batch && <p role="status">{t(labels[batch.state] ?? 'mgbatch.title')}{batch.error && ` · ${batch.error}`}</p>}
    {batch?.proposal?.directions?.map(item => <article key={item.ref} className="stack">
      <strong>{t('structure.newDirection')} · {item.code} — {item.name}</strong>
      {item.description && <p>{item.description}</p>}
      {item.origin_task_ref && <Link className="link" to={`/tasks/${item.origin_task_ref}`}>
        {t('structure.preceding')}
      </Link>}
    </article>)}
    {batch?.proposal?.items.map(item => <article key={item.ref} className="stack">
      <strong>{t(conflicts[item.ref] ? 'mgbatch.conflict' : labels[item.op])} · {item.title}</strong>
      {item.task_ref && <Link to={`/tasks/${item.task_ref}`}>{t('mgbatch.existing')}</Link>}
      {item.direction_ref && <div>{t('structure.direction')} · {
        batch.proposal?.directions?.find(direction => direction.ref === item.direction_ref)?.name ?? item.direction_ref
      }</div>}
      {item.parent_ref && <div>{t('structure.parent')} · {
        batch.proposal?.items.find(candidate => candidate.ref === item.parent_ref)?.title ?? item.parent_ref
      }</div>}
      {item.continuation_of && <div>{t('structure.preceding')} · {
        batch.proposal?.items.find(candidate => candidate.ref === item.continuation_of)?.title ?? item.continuation_of
      }</div>}
      <details>
        <summary>{t('mgbatch.details')}</summary>
        {[item.requirements, item.expected_results, item.criteria.map(row => row.title), item.depends_on]
          .map((lines, index) => <ul key={index}>{lines.map((line, n) => <li key={n}>{line}</li>)}</ul>)}
      </details>
      {conflicts[item.ref] && <div>
        <p>{conflicts[item.ref].reason}</p>
        {owner && conflicts[item.ref].task_matches.map(id => <div key={id}>
          <Link to={`/tasks/${id}`}>{id.slice(0, 8)}</Link>
          <button type="button" className="button" disabled={pending} onClick={() =>
            void send(() => managementChat.batchCommand(projectId, batch.id, 'resolve',
              { digest: batch.digest, resolutions: { [item.ref]: id } }, managementChat.key()))}>
            {t('mgbatch.useExisting')}
          </button>
        </div>)}
        {owner && <button type="button" className="button" disabled={pending} onClick={() =>
          void send(() => managementChat.batchCommand(projectId, batch.id, 'resolve',
            { digest: batch.digest, resolutions: { [item.ref]: null } }, managementChat.key()))}>{t('mgbatch.drop')}</button>}
      </div>}
    </article>)}
    {batch?.result?.items?.map(line => <Link key={line.ref} to={`/tasks/${line.task_id}`}>
      {batch.proposal?.items.find(item => item.ref === line.ref)?.title ?? line.task_id}
    </Link>)}
    {batch?.response_schema && <div className="stack">
      <details>
        <summary>{t('mgplan.responseSchema')}</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {JSON.stringify({ input: batch.input, example: batch.response_schema }, null, 2)}
        </pre>
      </details>
      <label>{t('mgplan.response')}
        <textarea value={response} maxLength={262144} rows={7} onChange={event => setResponse(event.target.value)} />
      </label>
      <button type="button" className="button" disabled={pending || !response.trim()} onClick={() =>
        void send(() => managementChat.batchCommand(projectId, batch.id, 'response',
          { response }, managementChat.key()))}>{t('mgplan.submitResponse')}</button>
    </div>}
    {((owner && canPrepare && !open) || batch?.state === 'proposed') && <label>{t('mgplan.reason')}
      <textarea rows={2} maxLength={4000} value={reason} onChange={event => setReason(event.target.value)} />
    </label>}
    {owner && canPrepare && !open && <button type="button" className="button primary"
      disabled={pending || !reason.trim()} onClick={() =>
        void send(() => managementChat.prepareBatch(projectId, {
          revision_id: revisionId, progress_version: progressVersion, reason: reason.trim(),
        }, managementChat.key()))}>{t('mgbatch.prepare')}</button>}
    {batch?.state === 'proposed' && <div className="row">
      <button type="button" className="button primary" disabled={pending || !reason.trim() || !!Object.keys(conflicts).length}
        onClick={() => void send(() => managementChat.batchCommand(projectId, batch.id, 'decision',
          { digest: batch.digest, reason: reason.trim(), decision: 'approve' }, managementChat.key()))}>
        {t('mgbatch.apply')}
      </button>
      {owner && <button type="button" className="button" disabled={pending || !reason.trim()}
        onClick={() => void send(() => managementChat.batchCommand(projectId, batch.id, 'decision',
          { digest: batch.digest, reason: reason.trim(), decision: 'reject' }, managementChat.key()))}>
        {t('mgplan.reject')}
      </button>}
    </div>}
    {owner && open && batch && <button type="button" className="button" disabled={pending}
      onClick={() => void send(() => managementChat.batchCommand(projectId, batch.id, 'cancel', {}, managementChat.key()))}>
      {t('mgbatch.cancel')}
    </button>}
    {error && <p role="alert">{t('mgchat.error')}</p>}
  </section>;
}
