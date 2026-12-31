import { useState } from 'react';
import { describeApiError } from '../api/errors';
import type { SpecRevision, Task, TaskEvent } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { copyChatText } from '../shared/chat/AppTrekChat';
import { ErrorBanner } from './ErrorBanner';
import { MarkdownView } from './MarkdownView';

export function TaskSpecification({ task, revisions, events, canEdit, owner, nameFor, onEdit, reload }: {
  task: Task; revisions: SpecRevision[]; events: TaskEvent[]; canEdit: boolean; owner: boolean;
  nameFor: (id: string) => string; onEdit: (revision?: SpecRevision) => void; reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const working = revisions.find((item) => item.id === task.working_spec_revision_id) ?? revisions[0];
  const approved = revisions.find((item) => item.id === task.approved_spec_revision_id);
  const revision = revisions.find((item) => item.id === selectedId) ?? working;
  const decision = events.find((event) => event.spec_revision_id === revision?.id && event.command === 'spec_approved');
  const canDecide = owner && !task.archived && revision?.id === task.working_spec_revision_id
    && task.spec_state && ['draft', 'discussing', 'returned'].includes(task.spec_state);

  async function decide(action: 'discuss' | 'return' | 'approve') {
    if (!revision || pending) return;
    setPending(true);
    setError(null);
    try {
      await client.decideSpecRevision(task.id, revision.id, { decision: action, expected_version: task.version });
      await reload();
    } catch (issue) {
      setError(describeApiError(issue, t).message);
      await reload().catch(() => undefined);
    } finally {
      setPending(false);
    }
  }

  async function copy(release: SpecRevision) {
    setError(null);
    setNotice('');
    if (await copyChatText(release.body)) setNotice(t('mgt02.copied'));
    else setError(t('mgt02.copyFailed'));
  }

  function download(release: SpecRevision) {
    const url = URL.createObjectURL(new Blob([release.body], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `task-${task.number}-spec-${release.number}.md`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <section className="card stack">
    <p className="muted">{t(`mgt02.spec.${task.spec_state ?? 'legacy'}`)}</p>
    <ErrorBanner message={error} />
    {notice && <p role="status">{notice}</p>}
    {approved && <div className="row wrap">
      <button type="button" className="button" onClick={() => setSelectedId(approved.id)}>
        {t('mgt02.approvedRevision')} #{approved.number}
      </button>
      <button type="button" className="button" onClick={() => void copy(approved)}>{t('mgt02.copySpec')}</button>
      <button type="button" className="button" onClick={() => download(approved)}>{t('mgt02.exportSpec')}</button>
    </div>}
    {revision && <>
      <h3>{t('task.specRevisionN')} #{revision.number}</h3>
      <p className="muted">{nameFor(revision.created_by)} · {revision.created_at && new Date(revision.created_at).toLocaleString()}
        {' · '}{t(revision.source === 'manager' ? 'mgt02.managerSource' : 'mgt02.manualSource')}</p>
      {decision && <p className="muted">{t('mgt02.spec.approved')} · {nameFor(decision.actor_participant_id)}
        {decision.at && ` · ${new Date(decision.at).toLocaleString()}`}</p>}
      <MarkdownView source={revision.body} />
      <details>
        <summary>{t('task.specHistory')}</summary>
        <ul className="spec-list">
          {revisions.map((item) => <li key={item.id}>
            <button type="button" className="button" aria-pressed={item.id === revision.id}
              onClick={() => setSelectedId(item.id)}>{t('task.specRevisionN')} #{item.number}
              {item.id === working?.id && ` · ${t('mgt02.workingRevision')}`}</button>
          </li>)}
        </ul>
      </details>
    </>}
    <div className="form-actions">
      {canEdit && <button type="button" className="button" onClick={() => { setSelectedId(undefined); onEdit(working); }}>{t('mgt02.editSpec')}</button>}
      {canDecide && <>
        <button type="button" className="button primary" disabled={pending} onClick={() => void decide('approve')}>{t('mgt02.specApprove')}</button>
        {task.spec_state !== 'discussing' && <button type="button" className="button" disabled={pending} onClick={() => void decide('discuss')}>{t('mgt02.specDiscuss')}</button>}
        {task.spec_state !== 'returned' && <button type="button" className="button" disabled={pending} onClick={() => void decide('return')}>{t('mgt02.specReturn')}</button>}
      </>}
    </div>
  </section>;
}
