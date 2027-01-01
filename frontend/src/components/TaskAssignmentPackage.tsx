import { useState } from 'react';
import { describeApiError } from '../api/errors';
import type { AssignmentPackage } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { copyChatText } from '../shared/chat/AppTrekChat';
import { ErrorBanner } from './ErrorBanner';

export function TaskAssignmentPackage({ taskId, taskNumber, reload }: {
  taskId: string;
  taskNumber: number;
  reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const [delivery, setDelivery] = useState<AssignmentPackage>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function exportPackage(mode: 'copy' | 'download') {
    setPending(true);
    setError(null);
    setNotice('');
    setDelivery(undefined);
    try {
      const pack = await client.getAssignmentPackage(taskId);
      if (mode === 'copy') {
        if (!await copyChatText(pack.markdown)) {
          setError(t('mgt02.copyFailed'));
          return;
        }
        setNotice(t('mgt02.copied'));
      } else {
        const url = URL.createObjectURL(new Blob([pack.markdown], { type: 'text/markdown;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `task-${taskNumber}-assignment.md`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setDelivery(pack);
    } catch (issue) {
      setError(describeApiError(issue, t).message);
    } finally {
      setPending(false);
    }
  }

  async function confirmDelivery() {
    if (!delivery || pending) return;
    setPending(true);
    setError(null);
    try {
      await client.confirmAssignmentDelivery(taskId, {
        expected_version: delivery.task_version, assignment_id: delivery.assignment_id,
        spec_revision_id: delivery.spec_revision_id,
      });
      setDelivery(undefined);
      setNotice(t('mgt03.deliveryRecorded'));
      await reload();
    } catch (issue) {
      setError(describeApiError(issue, t).message);
    } finally {
      setPending(false);
    }
  }

  return <section className="card stack">
    <h3>{t('mgt03.assignmentPackage')}</h3>
    <ErrorBanner message={error} />
    {notice && <p role="status">{notice}</p>}
    <div className="row wrap">
      <button type="button" className="button" disabled={pending} onClick={() => void exportPackage('copy')}>{t('mgt03.copyPackage')}</button>
      <button type="button" className="button" disabled={pending} onClick={() => void exportPackage('download')}>{t('mgt03.downloadPackage')}</button>
      {delivery && <button type="button" className="button" disabled={pending} onClick={() => void confirmDelivery()}>{t('mgt03.confirmDelivery')}</button>}
    </div>
  </section>;
}
