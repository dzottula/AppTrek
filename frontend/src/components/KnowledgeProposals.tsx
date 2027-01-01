import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import type {
  KnowledgeProposal,
  KnowledgeProposalDetail,
  ProjectDocument,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useSecretaryUpdates } from '../realtime/EventStreamProvider';
import { LineDiff } from '../shared/diff/LineDiff';
import { Badge, Button } from '../shared/ui';

type DecisionKind = 'accept' | 'reject' | 'defer' | 'reopen';

const DIFF_MAX_ROWS = 400;

const STATUS_TONE: Record<KnowledgeProposal['status'], 'accent' | 'warn' | 'success' | 'neutral'> = {
  open: 'accent',
  deferred: 'warn',
  accepted: 'success',
  rejected: 'neutral',
};

function documentHref(projectId: string, documentId: string): string {
  return `/projects/${projectId}/knowledge?document=${encodeURIComponent(documentId)}`;
}

function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '—';
}

export interface KnowledgeProposalsProps {
  projectId: string;
  /** Доработка через чат (§7.3): текст-заготовка уходит в композер. */
  onRefine: (proposalTitle: string) => void;
  /** Сигнал наружу: канал Даши стоит перечитать (решение применено). */
  onChannelChanged?: () => void;
}

/**
 * Предложения Даши по знаниям (KNOW-04 §7.2–§7.3, KNOW-04.1 В3/В4/В5):
 * список предложений канала `secretary`. Решения принимает владелец проекта
 * (В5); каждое согласование относится к точному предмету (digest); принятие
 * git-import предложения запрещено бэкендом (appliable:false). Пустой список
 * не рисуется — никаких выдуманных карточек.
 */
export function KnowledgeProposals({
  projectId,
  onRefine,
  onChannelChanged,
}: KnowledgeProposalsProps) {
  const { t } = useI18n();
  const client = useApiClient();

  const [proposals, setProposals] = useState<KnowledgeProposal[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [details, setDetails] = useState<Record<string, KnowledgeProposalDetail>>({});
  const [loadingDetail, setLoadingDetail] = useState<string | null>(null);
  const [decision, setDecision] = useState<{ id: string; kind: DecisionKind } | null>(null);
  const [rationale, setRationale] = useState('');
  const [rationaleError, setRationaleError] = useState(false);
  // KNOW-04.2 (§5): подтверждение публикации закрытых источников (только accept).
  const [confirmClosed, setConfirmClosed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Текущее состояние целевого документа: «до» для метаданных и заголовки
  // связей (detail ответ бэкенда этих данных не содержит — читаем из
  // существующего GET /documents/{id}, бэкенд не меняется).
  const [targetDoc, setTargetDoc] = useState<ProjectDocument | null>(null);
  const [linkTitles, setLinkTitles] = useState<Record<string, string>>({});

  const requestRef = useRef(0);
  const detailRequestRef = useRef(0);

  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const result = await client.knowledgeProposals.list(projectId);
      if (requestRef.current !== request) return;
      setProposals(result.proposals);
      setLoadError(false);
    } catch (err) {
      if (requestRef.current !== request) return;
      setLoadError(true);
      setError(describeApiError(err, t).message);
    }
  }, [client, projectId, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Предложения может создать только Даша — перечитываем список, когда канал
  // менялся (ответ Даши, блокировка хода).
  useSecretaryUpdates(projectId, () => void reload());

  const openDetails = useCallback(async (proposalId: string) => {
    const request = ++detailRequestRef.current;
    setLoadingDetail(proposalId);
    setError(null);
    try {
      const result = await client.knowledgeProposals.get(proposalId);
      if (detailRequestRef.current !== request) return;
      setDetails((current) => ({ ...current, [proposalId]: result.proposal }));
      const target = result.proposal.target_document;
      setTargetDoc(null);
      setLinkTitles({});
      if (target?.document_id) {
        client.getDocument(target.document_id)
          .then((document) => {
            if (detailRequestRef.current === request) setTargetDoc(document);
          })
          .catch(() => {
            // Текущее состояние целевого документа недоступно — показываем
            // честные прочерки, ошибку карточки это не поднимает.
          });
      }
      const links = result.proposal.knowledge.links ?? [];
      links.slice(0, 20).forEach((linkId) => {
        client.getDocument(linkId)
          .then((document) => {
            if (detailRequestRef.current === request) {
              setLinkTitles((current) => ({ ...current, [linkId]: document.title }));
            }
          })
          .catch(() => {
            // Связь недоступна — останется короткий идентификатор.
          });
      });
    } catch (err) {
      if (detailRequestRef.current !== request) return;
      setError(describeApiError(err, t).message);
    } finally {
      if (detailRequestRef.current === request) {
        setLoadingDetail(null);
      }
    }
  }, [client, t]);

  /**
   * KNOW-04.2 (§5): открытие окна решения. Для accept деталь должна быть
   * загружена (closed_sources приходит только в GET /proposals/{id}); если её
   * ещё нет — загружаем. Ошибка загрузки детелей не открывает окно.
   */
  const startDecision = useCallback(async (proposal: KnowledgeProposal, kind: DecisionKind) => {
    setNotice(null);
    if (kind === 'accept' && !details[proposal.id]) {
      const request = ++detailRequestRef.current;
      setLoadingDetail(proposal.id);
      setError(null);
      try {
        const result = await client.knowledgeProposals.get(proposal.id);
        if (detailRequestRef.current !== request) return;
        setDetails((current) => ({ ...current, [proposal.id]: result.proposal }));
      } catch (err) {
        if (detailRequestRef.current !== request) return;
        setError(describeApiError(err, t).message);
        return;
      } finally {
        if (detailRequestRef.current === request) {
          setLoadingDetail(null);
        }
      }
    }
    setDecision({ id: proposal.id, kind });
    setRationale('');
    setRationaleError(false);
    setConfirmClosed(false);
  }, [client, details, t]);

  const reloadAll = useCallback(async () => {
    await reload();
    setDetails({});
    setDecision(null);
    setRationale('');
    setRationaleError(false);
    setConfirmClosed(false);
  }, [reload]);

  const closeDecision = () => {
    setDecision(null);
    setRationale('');
    setRationaleError(false);
    setConfirmClosed(false);
  };

  const submit = async (kind: DecisionKind, proposal: KnowledgeProposal) => {
    if (rationale.trim() === '') {
      setRationaleError(true);
      return;
    }
    setBusy(true);
    setError(null);
    const body = { rationale: rationale.trim() };
    // KNOW-04.2 (§5): confirm_closed_sources передаётся только для accept
    // и только когда detail пометил предложение закрытыми источниками.
    const needsClosedConfirm =
      kind === 'accept' && details[proposal.id]?.closed_sources === true;
    try {
      if (kind === 'accept' || kind === 'reject') {
        await client.knowledgeProposals.decide(proposal.id, {
          decision: kind,
          rationale: body.rationale,
          document_digest: proposal.knowledge.digest,
          ...(needsClosedConfirm ? { confirm_closed_sources: true } : {}),
        });
        if (kind === 'accept') {
          const documentId = proposal.knowledge.target.document_id;
          // Честный отчёт о применении: какая ревизия целевого документа
          // актуальна теперь (создание документа: без номера ревизии).
          if (documentId) {
            try {
              const document = await client.getDocument(documentId);
              setNotice(
                t('proposals.appliedNotice')
                  .replace('{title}', document.title)
                  .replace('{revision}', String(document.latest?.revision_number ?? '—')),
              );
            } catch {
              setNotice(t('proposals.appliedNoticeSimple'));
            }
          } else {
            setNotice(t('proposals.appliedNoticeSimple'));
          }
        } else {
          setNotice(t('proposals.rejectedNotice'));
        }
      } else if (kind === 'defer') {
        await client.knowledgeProposals.defer(proposal.id, body);
        setNotice(t('proposals.deferredNotice'));
      } else {
        await client.knowledgeProposals.reopen(proposal.id, body);
        setNotice(t('proposals.reopenedNotice'));
      }
      await reloadAll();
      onChannelChanged?.();
    } catch (err) {
      if (err instanceof ApiError && (
        err.status === 409 &&
        ['document_changed', 'document_conflict', 'stale_proposal'].includes(err.reason_code)
      )) {
        // Документ изменился после подготовки предложения: согласование не
        // переносится на новое содержание (§7.3) — перечитываем состояние.
        setNotice(t('proposals.documentChanged'));
        await reloadAll();
        onChannelChanged?.();
      } else if (err instanceof ApiError && err.status === 409 && err.reason_code === 'already_decided') {
        // В4: повторное согласование — перечитать итоговое состояние.
        setNotice(t('error.already_decided'));
        await reloadAll();
        onChannelChanged?.();
      } else {
        setError(describeApiError(err, t).message);
      }
    } finally {
      setBusy(false);
    }
  };

  if (proposals.length === 0) {
    // Пустой список — ничего не показываем (и ошибку загрузки показываем).
    if (!loadError && !error && !notice) return null;
    return (
      <section className="card knowledge-proposals" data-testid="knowledge-proposals">
        <ErrorLine message={error} />
        {loadError && !error ? <p className="muted">{t('proposals.loadError')}</p> : null}
        {notice ? <div className="notice">{notice}</div> : null}
      </section>
    );
  }

  return (
    <section className="card knowledge-proposals" data-testid="knowledge-proposals">
      <h3>{t('proposals.title')}</h3>
      <ErrorLine message={error} />
      {notice ? <div className="notice">{notice}</div> : null}
      <ul className="stack knowledge-proposals-list">
        {proposals.map((proposal) => (
          <ProposalCard
            key={proposal.id}
            projectId={projectId}
            proposal={proposal}
            detail={details[proposal.id]}
            loadingDetail={loadingDetail === proposal.id}
            decision={decision?.id === proposal.id ? decision.kind : null}
            rationale={decision?.id === proposal.id ? rationale : ''}
            rationaleError={decision?.id === proposal.id ? rationaleError : false}
            busy={busy}
            targetDoc={targetDoc}
            linkTitles={linkTitles}
            onOpenDetails={() => void openDetails(proposal.id)}
            onStartDecision={(kind) => void startDecision(proposal, kind)}
            onRationaleChange={(value) => {
              setRationale(value);
              if (value.trim() !== '') setRationaleError(false);
            }}
            confirmClosed={decision?.id === proposal.id ? confirmClosed : false}
            onConfirmClosedChange={setConfirmClosed}
            onConfirm={() => decision && void submit(decision.kind, proposal)}
            onCancelDecision={closeDecision}
            onRefine={() => onRefine(proposal.title)}
          />
        ))}
      </ul>
    </section>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="knowledge-proposals__error" role="alert">
      {message}
    </p>
  );
}

interface ProposalCardProps {
  projectId: string;
  proposal: KnowledgeProposal;
  detail?: KnowledgeProposalDetail;
  loadingDetail: boolean;
  decision: DecisionKind | null;
  rationale: string;
  rationaleError: boolean;
  busy: boolean;
  /** KNOW-04.2 (§5): подтверждение публикации закрытых источников (accept). */
  confirmClosed: boolean;
  targetDoc: ProjectDocument | null;
  linkTitles: Record<string, string>;
  onOpenDetails: () => void;
  onStartDecision: (kind: DecisionKind) => void;
  onRationaleChange: (value: string) => void;
  onConfirmClosedChange: (checked: boolean) => void;
  onConfirm: () => void;
  onCancelDecision: () => void;
  onRefine: () => void;
}

function ProposalCard(props: ProposalCardProps) {
  const { t } = useI18n();
  const {
    projectId,
    proposal,
    detail,
    loadingDetail,
    decision,
    rationale,
    rationaleError,
    busy,
    confirmClosed,
    targetDoc,
    linkTitles,
    onOpenDetails,
    onStartDecision,
    onRationaleChange,
    onConfirmClosedChange,
    onConfirm,
    onCancelDecision,
    onRefine,
  } = props;
  const knowledge = proposal.knowledge;
  const appliable = knowledge.appliable !== false;
  const open = proposal.status === 'open';
  const expanded = Boolean(detail);
  // Закрытые источники требуют явного подтверждения только при принятии.
  const closedSources = decision === 'accept' && detail?.closed_sources === true;

  return (
    <li className="stack knowledge-proposal" data-testid={`knowledge-proposal-${proposal.id}`}>
      <div className="row-head">
        <div className="stack knowledge-proposal__head">
          <strong>{proposal.title}</strong>
          <div className="chips">
            <Badge tone={STATUS_TONE[proposal.status]}>
              {t(`proposals.status.${proposal.status}`)}
            </Badge>
            <Badge>{t(`proposals.action.${knowledge.action}`)}</Badge>
          </div>
        </div>
      </div>

      {!appliable ? (
        <div className="notice notice-conflict knowledge-proposal__git" role="note">
          <div>
            <div>{t('proposals.gitImport')}</div>
            <div className="muted">{t('proposals.gitImportNote')}</div>
          </div>
        </div>
      ) : null}

      <dl className="knowledge-proposal__meta">
        <div>
          <dt>{t('proposals.targetDocument')}</dt>
          <dd>
            {knowledge.target.document_id ? (
              <Link className="link" to={documentHref(projectId, knowledge.target.document_id)}>
                {targetDoc?.title ?? knowledge.target.key}
              </Link>
            ) : (
              <span>{knowledge.target.key}</span>
            )}
          </dd>
        </div>
        <div>
          <dt>{t('proposals.rationale')}</dt>
          <dd>{knowledge.rationale}</dd>
        </div>
      </dl>

      {(knowledge.sources ?? []).length > 0 ? (
        <div className="knowledge-proposal__sources">
          <span className="muted">{t('proposals.sources')}:</span>
          <ul>
            {knowledge.sources.map((source, index) => (
              <li key={`${source.type}-${index}`}>
                {source.accessible && source.label ? (
                  <span>{source.label}</span>
                ) : (
                  <span className="muted">
                    {t('proposals.sourceUnavailable')}
                    {source.id_tail ? ` (${shortId(source.id_tail)})` : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="controls">
        {open ? (
          <>
            {!expanded ? (
              <Button pending={loadingDetail} onClick={onOpenDetails}>
                {t('proposals.details')}
              </Button>
            ) : null}
            <Button
              variant="primary"
              disabled={!appliable}
              title={appliable ? undefined : t('proposals.gitImport')}
              onClick={() => onStartDecision('accept')}
            >
              {t('proposals.accept')}
            </Button>
            <Button onClick={() => onStartDecision('reject')}>{t('proposals.reject')}</Button>
            <Button onClick={() => onStartDecision('defer')}>{t('proposals.defer')}</Button>
            <Button onClick={onRefine}>{t('proposals.refine')}</Button>
          </>
        ) : null}
        {proposal.status === 'deferred' ? (
          <Button onClick={() => onStartDecision('reopen')}>{t('proposals.reopen')}</Button>
        ) : null}
      </div>

      {decision ? (
        <form
          className="stack knowledge-proposal__decision"
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <strong>{t(`proposals.${decision}Title`)}</strong>
          <label className="field">
            <span>{t('proposals.rationaleLabel')}</span>
            <textarea
              value={rationale}
              rows={2}
              onChange={(event) => onRationaleChange(event.target.value)}
              aria-invalid={rationaleError || undefined}
            />
          </label>
          {rationaleError ? (
            <p className="muted" role="alert">{t('proposals.rationaleRequired')}</p>
          ) : null}
          {closedSources ? (
            <>
              <div className="notice knowledge-proposal__closed" role="note">
                {t('proposals.closedSourcesWarning')}
              </div>
              <label className="row">
                <input
                  type="checkbox"
                  checked={confirmClosed}
                  onChange={(event) => onConfirmClosedChange(event.target.checked)}
                />
                {t('proposals.closedSourcesConfirm')}
              </label>
            </>
          ) : null}
          <div className="controls">
            <Button
              type="submit"
              variant="primary"
              pending={busy}
              disabled={!rationale.trim() || (closedSources && !confirmClosed)}
            >
              {t('proposals.confirm')}
            </Button>
            <Button onClick={onCancelDecision}>{t('common.cancel')}</Button>
          </div>
        </form>
      ) : null}

      {open && loadingDetail ? (
        <p className="muted">{t('proposals.detailLoading')}</p>
      ) : null}

      {open && detail ? (
        <div className="stack knowledge-proposal__detail" data-testid={`proposal-detail-${proposal.id}`}>
          {detail.content == null ? null : detail.knowledge.action === 'update_content' ? (
            detail.base_revision?.content != null ? (
              <div className="stack">
                <div className="row-head">
                  <span className="muted">{t('proposals.diff.before')} → {t('proposals.diff.after')}</span>
                </div>
                <LineDiff
                  before={detail.base_revision.content}
                  after={detail.content}
                  maxRows={DIFF_MAX_ROWS}
                  truncatedLabel={t('proposals.diff.truncated')}
                  ariaLabel={`${t('proposals.diff.before')} → ${t('proposals.diff.after')}: ${proposal.title}`}
                  testId={`proposal-diff-${proposal.id}`}
                />
              </div>
            ) : (
              <div className="stack">
                <p className="muted">{t('proposals.diff.noBase')}</p>
                <LineDiff
                  before=""
                  after={detail.content}
                  maxRows={DIFF_MAX_ROWS}
                  truncatedLabel={t('proposals.diff.truncated')}
                  ariaLabel={t('proposals.diff.after')}
                  testId={`proposal-diff-${proposal.id}`}
                />
              </div>
            )
          ) : detail.knowledge.action === 'create_document' ? (
            <div className="stack">
              <span className="muted">{t('proposals.diff.fullText')}</span>
              <LineDiff
                before=""
                after={detail.content}
                maxRows={DIFF_MAX_ROWS}
                truncatedLabel={t('proposals.diff.truncated')}
                ariaLabel={t('proposals.diff.fullText')}
                testId={`proposal-diff-${proposal.id}`}
              />
            </div>
          ) : null}

          {detail.knowledge.action === 'update_metadata' ? (
            <MetadataDiff
              beforeDoc={targetDoc}
              after={detail.knowledge.metadata}
              title={detail.knowledge.title}
            />
          ) : null}

          {detail.knowledge.action === 'add_links' ? (
            <div className="stack">
              <span className="muted">{t('proposals.diff.links')}</span>
              <ul className="event-list">
                {(detail.knowledge.links ?? []).map((linkId) => (
                  <li key={linkId} className="spec-item">
                    <Link className="link" to={documentHref(projectId, linkId)}>
                      {linkTitles[linkId] ?? shortId(linkId)}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function MetadataDiff({
  beforeDoc,
  after,
  title,
}: {
  beforeDoc: ProjectDocument | null;
  after: KnowledgeProposalDetail['knowledge']['metadata'];
  title: string | null;
}) {
  const { t } = useI18n();
  const rows: Array<{ field: string; before: string; value: string }> = [
    {
      field: t('knowledge.editor.title'),
      before: beforeDoc?.title ?? '—',
      value: title ?? beforeDoc?.title ?? '—',
    },
    {
      field: t('knowledge.category.all'),
      before: beforeDoc ? t(`knowledge.category.${beforeDoc.category}`) : '—',
      value: after?.category ? t(`knowledge.category.${after.category}`) : '—',
    },
    {
      field: t('knowledge.create.summary'),
      before: beforeDoc?.summary ?? '—',
      value: after?.summary ?? '—',
    },
    {
      field: t('knowledge.create.tags'),
      before: (beforeDoc?.tags ?? []).join(', ') || '—',
      value: (after?.tags ?? []).join(', ') || '—',
    },
  ];
  return (
    <div className="stack">
      <span className="muted">{t('proposals.diff.metadata')}</span>
      <table className="knowledge-proposal__metadata" data-testid="proposal-metadata-diff">
        <thead>
          <tr>
            <th scope="col" />
            <th scope="col">{t('proposals.metadata.before')}</th>
            <th scope="col">{t('proposals.metadata.after')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.field}>
              <th scope="row">{row.field}</th>
              <td>{row.before}</td>
              <td>{row.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
