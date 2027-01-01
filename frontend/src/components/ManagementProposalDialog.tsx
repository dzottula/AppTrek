import { Link } from 'react-router-dom';
import type { ManagementProposal, StrategyMessage } from '../api/types';
import { useI18n } from '../i18n';
import { Dialog } from '../shared/ui';
import { ErrorBanner } from './ErrorBanner';
import { MarkdownView } from './MarkdownView';

export const managementProposalTitle = {
  draft_spec: 'mgt02.proposedSpec',
  create_tasks: 'mgt02.proposedTasks',
  assign_executor: 'mgt03.proposedExecutor',
  assess_result: 'mgt03.resultAnalysis',
  assign_reviewer: 'mgt03.proposedReviewer',
  request_revision: 'mgt03.proposedRevision',
} as const;

export function ManagementProposalDialog({ proposal, source, canDecide, pending, error, onClose, onDecision }: {
  proposal: ManagementProposal; source?: StrategyMessage; canDecide: boolean;
  pending: boolean; error: string; onClose: () => void; onDecision: (decision: 'accept' | 'reject') => void;
}) {
  const { t } = useI18n();
  const { payload, result, status } = proposal;
  const canResolve = canDecide && status === 'open';
  return <Dialog open className="management-proposal-dialog" onClose={onClose}
    title={t(managementProposalTitle[payload.kind])}
    actions={<>
      {canResolve && <>
        <button type="button" className="button primary" disabled={pending} onClick={() => onDecision('accept')}>
          {t(payload.kind === 'draft_spec' ? 'mgt02.saveDraft' :
            payload.kind === 'assign_executor' ? 'mgt03.confirmAssignment' : 'mgt02.acceptProposal')}
        </button>
        <button type="button" className="button" disabled={pending} onClick={() => onDecision('reject')}>{t('mgt02.rejectProposal')}</button>
      </>}
      <button type="button" className="button" onClick={onClose}>
        {t(canResolve ? 'mgt02.continueDiscussion' : 'common.close')}
      </button>
    </>}>
    <div className="stack management-proposal-content">
      <p className="muted">{t(`mgt02.proposal.${status}`)}</p>
      <ErrorBanner message={error} />
      {payload.kind === 'draft_spec' && <MarkdownView source={payload.body} />}
      {payload.kind === 'assign_executor' && <>
        <strong>{payload.participant_name}</strong>
        <MarkdownView source={payload.reason} />
      </>}
      {payload.kind === 'assign_reviewer' && <>
        <strong>{payload.participant_name}</strong>
        <MarkdownView source={payload.reason} />
      </>}
      {payload.kind === 'assess_result' && <>
        <p>{t(`mgt03.recommendation.${payload.recommendation}`)}</p>
        {payload.findings.map((item, index) => <div key={index} className="card">
          <strong>{item.criterion} · {t(`mgt03.finding.${item.status}`)}</strong>
          <MarkdownView source={item.basis} />
        </div>)}
      </>}
      {payload.kind === 'request_revision' && <>
        <MarkdownView source={payload.reason} />
        {payload.findings.map((item, index) => <div key={index} className="card">
          <strong>{item.criterion}</strong>
          <MarkdownView source={item.basis} />
          <p>{t('mgt03.expectedCorrection')} · {item.expected}</p>
          <p>{t('mgt03.recheck')} · {item.verification}</p>
        </div>)}
      </>}
      {payload.kind === 'create_tasks' && <>
        {payload.directions.map((direction) => <div key={direction.ref}>
          <strong>{direction.code} · {direction.name}</strong>
          {direction.description && <p>{direction.description}</p>}
        </div>)}
        {payload.tasks.map((task) => <div key={task.ref} className="card">
          <strong>{task.title}</strong>
          <p>{task.description}</p><p>{task.goal}</p><p>{task.reason}</p>
          {task.direction_ref && <p>{t('mgt02.direction')} {payload.directions.find((row) => row.ref === task.direction_ref)?.name ?? task.direction_ref}</p>}
          {task.parent_ref && <p>{t('mgt02.parent')} {payload.tasks.find((row) => row.ref === task.parent_ref)?.title ?? task.parent_ref}</p>}
          {task.depends_on.length > 0 && <p>{t('mgt02.dependencies')} {task.depends_on.map((ref) => payload.tasks.find((row) => row.ref === ref)?.title ?? ref).join(', ')}</p>}
          <p>{t('task.risk')} · {t(`risk.${task.risk}`)}</p>
        </div>)}
      </>}
      {source && <details><summary>{t('mgt02.proposalSource')}</summary><MarkdownView source={source.body} /></details>}
      {result?.task_ids?.map((id, index) => <Link className="link" to={`/tasks/${id}`} key={id} onClick={onClose}>
        {payload.kind === 'create_tasks' ? payload.tasks[index]?.title ?? t('task.title') : t('task.title')}
      </Link>)}
      {result?.task_id && (payload.kind === 'draft_spec'
        ? <Link className="link" to={`/tasks/${result.task_id}?tab=spec`} onClick={onClose}>{t('task.tabSpec')}</Link>
        : <Link className="link" to={`/tasks/${result.task_id}`} onClick={onClose}>{t('task.title')}</Link>)}
    </div>
  </Dialog>;
}
