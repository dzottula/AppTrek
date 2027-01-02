import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../../../api/errors';
import type {
  ColleagueRun,
  Discussion,
  Message,
  MessageRevision,
  Proposal,
  ProposalStatus,
} from '../../../api/types';
import { useApiClient } from '../../../auth/AuthProvider';
import { formatDateTime } from '../../../app/dates';
import { notifyEntityRefresh } from '../../../app/entityRefresh';
import { nameFor, shortId, useParticipantNames } from '../../../app/participantNames';
import { pluralize } from '../../../app/projectData';
import { useEventReload } from '../../../app/useEventReload';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { useI18n } from '../../../i18n';
import {
  Button,
  Dialog,
  ErrorState,
  FormField,
  LoadingState,
  cx,
} from '../../../shared/ui';

const PROPOSAL_STATUS: Record<ProposalStatus, 'discussions.statusOpen' | 'discussions.statusAccepted' | 'discussions.statusRejected' | 'discussions.statusDeferred'> = {
  open: 'discussions.statusOpen',
  accepted: 'discussions.statusAccepted',
  rejected: 'discussions.statusRejected',
  deferred: 'discussions.statusDeferred',
};

function systemMessageReason(message: Message): string | null | undefined {
  const meta = message.meta;
  if (!meta || meta.source !== 'system') {
    return undefined;
  }
  return typeof meta.reason === 'string' ? meta.reason : null;
}

/** Формы единицы «сообщение» из ресурсов i18n («одна|две-четыре|пять»). */
function messageUnitForms(value: string): [string, string, string] | [string, string] {
  const parts = value.split('|');
  return parts.length === 2
    ? [parts[0], parts[1]]
    : [parts[0], parts[1], parts[2]];
}

export function DiscussionPanel({ discussionId }: { discussionId: string }) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const names = useParticipantNames();

  const [discussion, setDiscussion] = useState<Discussion | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Переписка свёрнута по умолчанию (DISC-01); предложения тоже раскрываются
  // по явной команде (CR-14).
  const [threadOpen, setThreadOpen] = useState(false);
  const [turns, setTurns] = useState<ColleagueRun[]>([]);
  useEffect(() => {
    setTurns([]);
    if (!threadOpen || !client.listDiscussionRuns || !messages.some(m => m.body?.includes('@'))) return;
    let live = true;
    let busy = false;
    async function read() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const result = await client.listDiscussionRuns(discussionId);
        if (live) setTurns(result ?? []);
      } catch {
        if (live) setTurns([]);
      } finally { busy = false; }
    }
    void read();
    const timer = setInterval(read, 7000);
    return () => { live = false; clearInterval(timer); };
  }, [threadOpen, client, discussionId, messages]);
  const [proposalsOpen, setProposalsOpen] = useState(false);

  const [messageBody, setMessageBody] = useState('');
  const [sending, setSending] = useState(false);
  const [messageError, setMessageError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [revisions, setRevisions] = useState<Record<string, MessageRevision[]>>({});
  const [revisionsOpen, setRevisionsOpen] = useState<Record<string, boolean>>({});
  const [revisionsLoading, setRevisionsLoading] = useState<Record<string, boolean>>({});
  const [revisionsError, setRevisionsError] = useState<string | null>(null);

  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  // Форма предложения и решение — контекстные диалоги по явной команде
  // (CR-14), а не постоянные формы в каждом обсуждении.
  const [proposalFormOpen, setProposalFormOpen] = useState(false);
  const [proposalTitle, setProposalTitle] = useState('');
  const [proposalBody, setProposalBody] = useState('');
  const [decision, setDecision] = useState<{
    proposal: Proposal;
    choice: 'accept' | 'reject';
  } | null>(null);
  const [decisionRationale, setDecisionRationale] = useState('');
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [creatingProposal, setCreatingProposal] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [loadedDiscussion, loadedMessages, loadedProposals] = await Promise.all([
      client.getDiscussion(discussionId),
      client.listMessages(discussionId),
      client.listProposals(discussionId),
    ]);
    setDiscussion(loadedDiscussion);
    setMessages(loadedMessages);
    setProposals(loadedProposals);
  }, [client, discussionId]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await reload();
    } catch (err) {
      setLoadError(describeApiError(err, t).message);
    } finally {
      setLoading(false);
    }
  }, [reload, t]);

  useEffect(() => {
    setDiscussion(null);
    setMessages([]);
    setProposals([]);
    setThreadOpen(false);
    setProposalsOpen(false);
    setProposalFormOpen(false);
    setProposalTitle('');
    setProposalBody('');
    setDecision(null);
    setDecisionRationale('');
    setProposalError(null);
    void load();
  }, [load]);

  useEventReload(
    () => {
      void reload().catch((err: unknown) => {
        setLoadError(describeApiError(err, t).message);
      });
    },
    (event) =>
      (event.type.startsWith('message.') ||
        event.type.startsWith('proposal.') ||
        event.type === 'discussion.created') &&
      (event.aggregate_id === discussionId ||
        event.project_id === discussion?.project_id),
  );

  function refreshLists() {
    if (discussion) {
      // Немедленная перечитка списка обсуждений на странице раздела.
      notifyEntityRefresh('discussions', discussion.project_id);
    }
  }

  async function onSendMessage(event: FormEvent) {
    event.preventDefault();
    if (!discussion || !messageBody.trim()) {
      return;
    }
    setSending(true);
    setMessageError(null);
    try {
      await client.createMessage(discussion.id, {
        expected_version: discussion.version,
        body: messageBody.trim(),
      });
      setMessageBody('');
      await reload();
      refreshLists();
    } catch (err) {
      setMessageError(describeApiError(err, t).message);
    } finally {
      setSending(false);
    }
  }

  function startEdit(message: Message) {
    setEditingId(message.id);
    setEditBody(message.body);
    setEditError(null);
  }

  async function onSaveEdit(message: Message) {
    if (!editBody.trim()) {
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      await client.editMessage(message.id, {
        expected_revision: message.current_revision,
        body: editBody.trim(),
      });
      setEditingId(null);
      await reload();
      refreshLists();
    } catch (err) {
      setEditError(describeApiError(err, t).message);
    } finally {
      setSavingEdit(false);
    }
  }

  async function toggleRevisions(message: Message) {
    const isOpen = revisionsOpen[message.id];
    setRevisionsOpen((current) => ({ ...current, [message.id]: !isOpen }));
    setRevisionsError(null);
    if (!isOpen && !revisions[message.id]) {
      setRevisionsLoading((current) => ({ ...current, [message.id]: true }));
      try {
        const loaded = await client.listMessageRevisions(message.id);
        setRevisions((current) => ({ ...current, [message.id]: loaded }));
      } catch (err) {
        setRevisionsError(describeApiError(err, t).message);
      } finally {
        setRevisionsLoading((current) => ({ ...current, [message.id]: false }));
      }
    }
  }

  async function toggleArchived() {
    if (!discussion) {
      return;
    }
    setArchiving(true);
    setArchiveError(null);
    try {
      const updated = await client.patchDiscussion(discussion.id, {
        expected_version: discussion.version,
        archived: !discussion.archived,
      });
      setDiscussion(updated);
      refreshLists();
    } catch (err) {
      setArchiveError(describeApiError(err, t).message);
    } finally {
      setArchiving(false);
    }
  }

  async function onCreateProposal(event: FormEvent) {
    event.preventDefault();
    if (!discussion || !proposalTitle.trim() || !proposalBody.trim()) {
      return;
    }
    setCreatingProposal(true);
    setProposalError(null);
    try {
      await client.createProposal(discussion.id, {
        title: proposalTitle.trim(),
        body: proposalBody.trim(),
      });
      setProposalTitle('');
      setProposalBody('');
      setProposalFormOpen(false);
      await reload();
      refreshLists();
    } catch (err) {
      setProposalError(describeApiError(err, t).message);
    } finally {
      setCreatingProposal(false);
    }
  }

  function openDecision(
    proposal: Proposal,
    choice: 'accept' | 'reject',
  ) {
    setDecision({ proposal, choice });
    setDecisionRationale('');
    setProposalError(null);
  }

  async function onDecide(event: FormEvent) {
    event.preventDefault();
    if (!decision) {
      return;
    }
    const text = decisionRationale.trim();
    if (!text) {
      // Без обоснования решение не отправляется.
      setProposalError(t('discussions.rationaleRequired'));
      return;
    }
    setDecidingId(decision.proposal.id);
    setProposalError(null);
    try {
      await client.decideProposal(decision.proposal.id, {
        decision: decision.choice,
        ...(decision.proposal.document_change && decision.choice==='accept' ?
          {document_digest:decision.proposal.document_change.digest}:{}),
        rationale: text,
      });
      setDecision(null);
      setDecisionRationale('');
      await reload();
      refreshLists();
    } catch (err) {
      setProposalError(describeApiError(err, t).message);
    } finally {
      setDecidingId(null);
    }
  }

  if (loading && !discussion) {
    return <LoadingState label={t('discussions.loadingEntity')} />;
  }

  if (!discussion) {
    return <ErrorState description={loadError ?? t('common.error')} />;
  }

  const participantIds = Array.from(
    new Set(messages.map((message) => message.author_participant_id)),
  );
  const threadLabel = threadOpen
    ? t('discussions.hideThread')
    : `${t('discussions.showThread')} (${messages.length} ${pluralize(messages.length, messageUnitForms(t('unit.messages')))})`;

  const openProposals = proposals.filter((proposal) => proposal.status === 'open');

  return (
    <div className="stack taskpanel">
      <div className="taskpanel-head">
        <div className="chips">
          <span className="chip">{t('entity.discussion')}</span>
          {discussion.archived ? (
            <span className="chip">{t('discussions.archive')}</span>
          ) : null}
          <span className="chip">
            {t('task.version')} {discussion.version}
          </span>
        </div>
        <h2>{discussion.title}</h2>
        <p className="muted">
          {t('common.author')}: {nameFor(names, discussion.created_by)} ·{' '}
          {t('common.created')}: {formatDateTime(discussion.created_at, lang)}
        </p>
        {discussion.task_id ? (
          <p>
            <span className="muted">{t('discussions.task')}: </span>
            <Link className="link" to={`/tasks/${discussion.task_id}`}>
              {shortId(discussion.task_id)}
            </Link>
          </p>
        ) : null}
        <div className="row wrap">
          <Button
            pending={archiving}
            onClick={() => void toggleArchived()}
          >
            {discussion.archived
              ? t('discussions.unarchive')
              : t('discussions.archiveAction')}
          </Button>
        </div>
        {discussion.archived ? (
          <div className="notice">{t('discussions.archived')}</div>
        ) : null}
        <ErrorBanner message={archiveError} />
        <ErrorBanner message={loadError} />
      </div>

      {/* Краткий итог/статус сверху (CR-14). */}
      <section className="card">
        <h3>{t('discussions.outcome')}</h3>
        <p className="muted">{t('discussions.outcomeNotConnected')}</p>
        {proposals.length > 0 ? (
          <p className="muted">
            {t('discussions.outcomeProposals')
              .replace('{total}', String(proposals.length))
              .replace('{open}', String(openProposals.length))}
          </p>
        ) : null}
      </section>

      <section className="card">
        <h3>{t('discussions.participants')}</h3>
        {participantIds.length === 0 ? (
          <p className="muted">{t('discussions.noParticipants')}</p>
        ) : (
          <ul className="disc-participants">
            {participantIds.map((participantId) => (
              <li key={participantId}>
                <span className="chip">{nameFor(names, participantId)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <details
        className="disc-thread"
        open={threadOpen}
        onToggle={(event) =>
          setThreadOpen((event.target as HTMLDetailsElement).open)
        }
      >
        <summary>{threadLabel}</summary>
        <ErrorBanner message={messageError} />
        <ErrorBanner message={editError} />
        <ErrorBanner message={revisionsError} />
        {messages.length === 0 ? (
          <p className="muted">{t('discussions.noMessages')}</p>
        ) : (
          <ul className="spec-list">
            {messages.map((message) => {
              const reason = systemMessageReason(message);
              const system = reason !== undefined;
              return (
                <li key={message.id} className="spec-item">
                  <div className="spec-head">
                    <strong>
                      #{message.number} · {nameFor(names, message.author_participant_id)}
                    </strong>
                    <span className="muted">
                      {formatDateTime(message.created_at, lang)}
                    </span>
                  </div>
                  {turns.filter(r => r.trigger_message_id === message.id).map(r =>
                    <Link className="link" key={r.id} to={'/logs?operation=' + r.id}>
                      {lang === 'ru' ? 'Диагностика' : 'Diagnostics'} · {r.error_code || r.status}
                    </Link>)}
                  {system ? (
                    <div className="notice">
                      <strong>{t('discussions.systemMessage')}</strong>
                      {reason ? (
                        <>
                          {' · '}
                          {t('discussions.systemReason')}: {reason}
                        </>
                      ) : null}
                      <pre className="spec-body">{message.body}</pre>
                    </div>
                  ) : editingId === message.id ? (
                    <div className="stack">
                      <textarea
                        aria-label={t('discussions.edit')}
                        value={editBody}
                        onChange={(event) => setEditBody(event.target.value)}
                        rows={3}
                      />
                      <div className="form-actions">
                        <Button
                          variant="primary"
                          pending={savingEdit}
                          onClick={() => void onSaveEdit(message)}
                        >
                          {t('discussions.saveEdit')}
                        </Button>
                        <Button onClick={() => setEditingId(null)}>
                          {t('common.cancel')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <pre className="spec-body">{message.body}</pre>
                  )}
                  {!system ? (
                    <div className="form-actions">
                      <Button onClick={() => startEdit(message)}>
                        {t('discussions.edit')}
                      </Button>
                      <Button
                        onClick={() => void toggleRevisions(message)}
                        pending={Boolean(revisionsLoading[message.id])}
                      >
                        {revisionsOpen[message.id]
                          ? t('discussions.hideRevisions')
                          : `${t('discussions.revisionsShort')} (v${message.current_revision})`}
                      </Button>
                    </div>
                  ) : null}
                  {revisionsOpen[message.id] ? (
                    <ul className="spec-list">
                      {(revisions[message.id] ?? []).length === 0 ? (
                        <li className="muted">{t('discussions.noRevisions')}</li>
                      ) : (
                        (revisions[message.id] ?? []).map((revision) => (
                          <li key={revision.id} className="spec-item">
                            <div className="spec-head">
                              <strong>v{revision.number}</strong>
                              <span className="muted">
                                {formatDateTime(revision.created_at, lang)}
                              </span>
                            </div>
                            <pre className="spec-body">{revision.body}</pre>
                          </li>
                        ))
                      )}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <form className="form disc-compose" onSubmit={onSendMessage}>
          <FormField label={t('discussions.newMessage')} htmlFor="disc-panel-message">
            <textarea
              id="disc-panel-message"
              value={messageBody}
              onChange={(event) => setMessageBody(event.target.value)}
              rows={3}
              placeholder={t('discussions.messagePlaceholder')}
              required
            />
          </FormField>
          <p className="hint">{t('discussions.mentionHint')}</p>
          <Button
            type="submit"
            variant="primary"
            pending={sending}
            disabled={!messageBody.trim()}
          >
            {sending ? t('discussions.sending') : t('discussions.send')}
          </Button>
        </form>
      </details>

      {/* Предложения раскрываются по явной команде; решение — диалог с
          обязательным обоснованием (CR-14). */}
      <section className="card">
        <div className="row-head">
          <h3>{t('discussions.proposals')}</h3>
          <Button
            variant="primary"
            onClick={() => {
              setProposalTitle('');
              setProposalBody('');
              setProposalError(null);
              setProposalFormOpen(true);
            }}
          >
            {t('discussions.newProposalAction')}
          </Button>
        </div>
        <details
          className="disc-proposals"
          open={proposalsOpen}
          onToggle={(event) =>
            setProposalsOpen((event.target as HTMLDetailsElement).open)
          }
        >
          <summary>
            {t('discussions.proposalsCount').replace(
              '{count}',
              String(proposals.length),
            )}
          </summary>
          {proposals.length === 0 ? (
            <p className="muted">{t('discussions.noProposals')}</p>
          ) : (
            <ul className="event-list">
              {proposals.map((proposal) => (
                <li key={proposal.id} className="event-item">
                  <div className="event-head">
                    <strong>{proposal.title}</strong>
                    <span
                      className={cx(
                        'chip',
                        proposal.status !== 'open' && 'chip-confirmed',
                      )}
                    >
                      {t(PROPOSAL_STATUS[proposal.status])}
                    </span>
                  </div>
                  <pre className="spec-body">{proposal.body}</pre>
                  {proposal.status === 'open' ? (
                    <div className="form-actions">
                      <Button
                        variant="primary"
                        disabled={decidingId === proposal.id}
                        onClick={() => openDecision(proposal, 'accept')}
                      >
                        {t('discussions.accept')}
                      </Button>
                      <Button
                        disabled={decidingId === proposal.id}
                        onClick={() => openDecision(proposal, 'reject')}
                      >
                        {t('discussions.reject')}
                      </Button>
                    </div>
                  ) : (
                    <p className="muted">
                      {t('discussions.decided')} ·{' '}
                      {formatDateTime(proposal.decided_at, lang)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </details>
      </section>

      {/* Диалог принятия решения: обоснование обязательно (CR-14). */}
      <Dialog
        open={decision !== null}
        onClose={() => setDecision(null)}
        title={t('discussions.decisionDialog')}
      >
        {decision ? (
          <form className="form" onSubmit={onDecide}>
            <p className="muted">
              <strong>{decision.proposal.title}</strong>
              {decision.choice==='accept' && decision.proposal.document_change && <span>
                {lang==='ru'?' · Записать документ ':' · Write document '}{decision.proposal.document_change.key}
              </span>}
            </p>
            {decision.proposal.document_change && <pre className="spec-body">{decision.proposal.body}</pre>}
            <p className="hint">{t('discussions.decisionDialogHint')}</p>
            <ErrorBanner message={proposalError} />
            <FormField
              label={t('discussions.rationale')}
              htmlFor="disc-decision-rationale"
            >
              <textarea
                id="disc-decision-rationale"
                value={decisionRationale}
                onChange={(event) => setDecisionRationale(event.target.value)}
                rows={3}
              />
            </FormField>
            <div className="form-actions">
              <Button
                type="submit"
                variant="primary"
                pending={decidingId === decision.proposal.id}
              >
                {decision.choice === 'accept'
                  ? t('discussions.accept')
                  : t('discussions.reject')}
              </Button>
              <Button onClick={() => setDecision(null)}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        ) : null}
      </Dialog>

      {/* Явная команда «Предложить решение» открывает диалог формы (CR-14). */}
      <Dialog
        open={proposalFormOpen}
        onClose={() => setProposalFormOpen(false)}
        title={t('discussions.newProposal')}
      >
        <form className="form" onSubmit={onCreateProposal}>
          <p className="hint">{t('discussions.proposalDialogHint')}</p>
          <ErrorBanner message={proposalError} />
          <FormField
            label={t('discussions.proposalTitle')}
            htmlFor="disc-panel-proposal-title"
          >
            <input
              id="disc-panel-proposal-title"
              value={proposalTitle}
              onChange={(event) => setProposalTitle(event.target.value)}
              required
              autoFocus
            />
          </FormField>
          <FormField
            label={t('discussions.proposalBody')}
            htmlFor="disc-panel-proposal-body"
          >
            <textarea
              id="disc-panel-proposal-body"
              value={proposalBody}
              onChange={(event) => setProposalBody(event.target.value)}
              rows={3}
              required
            />
          </FormField>
          <div className="form-actions">
            <Button
              type="submit"
              variant="primary"
              pending={creatingProposal}
              disabled={!proposalTitle.trim() || !proposalBody.trim()}
            >
              {creatingProposal
                ? t('common.creating')
                : t('discussions.createProposal')}
            </Button>
            <Button onClick={() => setProposalFormOpen(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
