import { useCallback, useEffect, useState } from 'react';
import { describeApiError } from '../../../api/errors';
import type { DocumentRevisionSummary, ProjectDocument } from '../../../api/types';
import { useApiClient } from '../../../auth/AuthProvider';
import { formatDateTime } from '../../../app/dates';
import { nameFor, useParticipantNames } from '../../../app/participantNames';
import { useEventReload } from '../../../app/useEventReload';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { useI18n } from '../../../i18n';
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  SafeMarkdown,
  Tabs,
} from '../../../shared/ui';

type ViewMode = 'preview' | 'source';

/** Режим просмотра по расширению ключа; формат определяется данными. */
type ContentKind = 'markdown' | 'code' | 'html' | 'unsupported';

const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'txt'];
const CODE_EXTENSIONS = [
  'json',
  'yaml',
  'yml',
  'csv',
  'js',
  'ts',
  'py',
  'sh',
  'xml',
  'toml',
  'ini',
  'css',
];
const HTML_EXTENSIONS = ['html', 'htm'];

function contentKind(key: string): ContentKind {
  const dot = key.lastIndexOf('.');
  const ext = dot >= 0 ? key.slice(dot + 1).toLowerCase() : '';
  if (MARKDOWN_EXTENSIONS.includes(ext)) {
    return 'markdown';
  }
  if (HTML_EXTENSIONS.includes(ext)) {
    return 'html';
  }
  if (CODE_EXTENSIONS.includes(ext)) {
    return 'code';
  }
  return 'unsupported';
}

/** Имя файла для скачивания: из ключа, расширение по ключу или .txt. */
function downloadName(doc: ProjectDocument): string {
  const dot = doc.key.lastIndexOf('/');
  const base = dot >= 0 ? doc.key.slice(dot + 1) : doc.key;
  if (/\.[a-z0-9]{1,8}$/i.test(base)) {
    return base;
  }
  return `${base || 'document'}.txt`;
}

function shortSha(sha: string | undefined): string {
  return sha ? `${sha.slice(0, 12)}…` : '—';
}

export function DocumentPanel({ documentId }: { documentId: string }) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const names = useParticipantNames();

  const [doc, setDoc] = useState<ProjectDocument | null>(null);
  const [revisions, setRevisions] = useState<DocumentRevisionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>('preview');

  const reload = useCallback(async () => {
    const [loadedDoc, loadedRevisions] = await Promise.all([
      client.getDocument(documentId),
      client.listDocumentRevisions(documentId),
    ]);
    setDoc(loadedDoc);
    setRevisions(loadedRevisions);
  }, [client, documentId]);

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
    setDoc(null);
    setRevisions([]);
    setView('preview');
    void load();
  }, [load]);

  // Документных SSE-событий в контракте нет; перечитка — по мутациям на
  // странице раздела и по повторному открытию карточки.
  useEventReload(
    () => {
      void reload().catch((err: unknown) => {
        setLoadError(describeApiError(err, t).message);
      });
    },
    (event) =>
      event.aggregate_id === documentId || event.payload?.document_id === documentId,
  );

  function onDownload() {
    if (!doc || doc.content === null) {
      return;
    }
    const blob = new Blob([doc.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = downloadName(doc);
    window.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  if (loading && !doc) {
    return <LoadingState label={t('documents.loadingEntity')} />;
  }

  if (!doc) {
    return <ErrorState description={loadError ?? t('common.error')} />;
  }

  const kind = contentKind(doc.key);
  const hasContent = doc.content !== null;

  return (
    <div className="stack taskpanel">
      <div className="taskpanel-head">
        <div className="chips">
          <span className="chip">{t('entity.document')}</span>
          <span className="chip">
            {doc.source_kind === 'git_import'
              ? t('documents.source.git')
              : t('documents.source.upload')}
          </span>
          {doc.kind === 'draft_tz' ? (
            <span className="chip">{t('documents.kindDraftTz')}</span>
          ) : null}
          {doc.latest ? (
            <span className="chip">
              {t('task.version')} v{doc.latest.revision_number}
            </span>
          ) : (
            <span className="chip">—</span>
          )}
        </div>
        <h2>{doc.title}</h2>
        <p className="muted doc-key">{doc.key}</p>
        <p className="muted">
          {t('common.author')}: {nameFor(names, doc.created_by)} ·{' '}
          {t('common.created')}: {formatDateTime(doc.created_at, lang)}
          {doc.latest ? ` · sha256 ${shortSha(doc.latest.sha256)}` : ''}
        </p>
        <div className="row wrap">
          <Button onClick={onDownload} disabled={!hasContent}>
            {t('documents.download')}
          </Button>
          {!hasContent ? <span className="hint">{t('documents.downloadDisabled')}</span> : null}
        </div>
        <ErrorBanner message={loadError} />
      </div>

      <section className="card">
        <div className="row-head">
          <h3>{t('documents.contentTitle')}</h3>
          {kind === 'markdown' && hasContent ? (
            <Tabs
              tabs={[
                { id: 'preview', label: t('documents.preview') },
                { id: 'source', label: t('documents.sourceView') },
              ]}
              active={view}
              onChange={(id) => setView(id as ViewMode)}
              ariaLabel={t('documents.viewToggle')}
            />
          ) : null}
        </div>
        {kind === 'html' ? (
          <div className="notice">{t('documents.htmlIsolated')}</div>
        ) : null}
        {kind === 'unsupported' && hasContent ? (
          <div className="notice">{t('documents.formatUnsupported')}</div>
        ) : null}
        {!hasContent ? (
          <EmptyState description={t('documents.noContent')} />
        ) : doc.content === null ? null : kind === 'markdown' ? (
          view === 'preview' ? (
            <SafeMarkdown content={doc.content} />
          ) : (
            <pre className="spec-body">{doc.content}</pre>
          )
        ) : kind === 'unsupported' ? null : (
          <pre className="spec-body">{doc.content}</pre>
        )}
      </section>

      <section className="card">
        <h3>{t('documents.revisions')}</h3>
        {revisions.length === 0 ? (
          <p className="muted">{t('documents.noRevisions')}</p>
        ) : (
          <ul className="spec-list">
            {revisions.map((revision) => (
              <li key={revision.id} className="spec-item">
                <div className="spec-head">
                  <strong>
                    {t('task.version')} v{revision.revision_number}
                  </strong>
                  <span className="muted">
                    {formatDateTime(revision.created_at, lang)}
                  </span>
                </div>
                <div className="muted event-meta">
                  {t('common.author')}: {nameFor(names, revision.created_by)} ·{' '}
                  sha256 {shortSha(revision.sha256)} ·{' '}
                  {revision.source === 'git_import'
                    ? t('documents.source.git')
                    : t('documents.source.upload')}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">{t('documents.oldRevisionsNote')}</p>
      </section>

      <section className="card">
        <h3>{t('documents.commentsTitle')}</h3>
        <p className="muted">{t('documents.commentsNotConnected')}</p>
      </section>

      <section className="card">
        <h3>{t('documents.editingTitle')}</h3>
        <p className="muted">{t('documents.adr051Note')}</p>
      </section>
    </div>
  );
}
