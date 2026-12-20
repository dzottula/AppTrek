import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { DocumentSourceKind, ProjectDocument } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { formatDate } from '../app/dates';
import { useScopeGuard } from '../app/useScopeGuard';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Button,
  Dialog,
  EmptyState,
  FormField,
  IconDocuments,
  LoadingState,
  SearchInput,
  cx,
} from '../shared/ui';

type KindFilter = 'all' | 'upload' | 'git_import' | 'draft_tz';

const KIND_FILTERS: Array<{ id: KindFilter; labelKey: TranslationKey }> = [
  { id: 'all', labelKey: 'documents.filterAll' },
  { id: 'upload', labelKey: 'documents.filterUpload' },
  { id: 'git_import', labelKey: 'documents.filterGit' },
  { id: 'draft_tz', labelKey: 'documents.filterDraft' },
];

/** Текстовые расширения, которые можно передать в uploadDocument как текст. */
const TEXT_EXTENSIONS = ['md', 'txt', 'json', 'yaml', 'yml', 'csv', 'html'];

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Чтение текста файла: file.text(), при отсутствии — FileReader. */
function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('file read failed'));
    reader.readAsText(file);
  });
}

function sourceLabelKey(source: DocumentSourceKind): TranslationKey {
  return source === 'git_import'
    ? 'documents.source.git'
    : 'documents.source.upload';
}

export function DocumentsPage({
  projectIdOverride,
}: {
  projectIdOverride?: string;
} = {}) {
  const params = useParams<{ projectId: string }>();
  const projectId = projectIdOverride ?? params.projectId;
  const { t, lang } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();

  const [documents, setDocuments] = useState<ProjectDocument[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');

  const [createOpen, setCreateOpen] = useState(false);
  const [uploadKey, setUploadKey] = useState('');
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadContent, setUploadContent] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);

  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const [dragOver, setDragOver] = useState(false);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [dropError, setDropError] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);

  // Защита от гонок при смене проекта (CR-03).
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${projectId ?? ''}`;

  // Смена scope сбрасывает документы и заметки операций.
  useEffect(() => {
    setDocuments(null);
    setLoadError(null);
    setCreateOpen(false);
    setUploadError(null);
    setUploadNotice(null);
    setImportError(null);
    setImportNotice(null);
    setDropNotice(null);
    setDropError(null);
  }, [projectId]);

  const load = useCallback(async () => {
    if (!projectId) {
      setDocuments([]);
      return;
    }
    const attempt = enter(scope);
    try {
      const list = await client.listDocuments(projectId);
      if (!isLive(scope, attempt)) {
        return;
      }
      setDocuments(list);
      setLoadError(null);
    } catch (err) {
      if (!isLive(scope, attempt)) {
        return;
      }
      setDocuments([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [client, projectId, t, enter, isLive, scope]);

  useEffect(() => {
    setDocuments(null);
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const list = documents ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((doc) => {
      if (kindFilter === 'upload' && doc.source_kind !== 'upload') {
        return false;
      }
      if (kindFilter === 'git_import' && doc.source_kind !== 'git_import') {
        return false;
      }
      if (kindFilter === 'draft_tz' && doc.kind !== 'draft_tz') {
        return false;
      }
      if (
        needle &&
        !`${doc.title} ${doc.key}`.toLowerCase().includes(needle)
      ) {
        return false;
      }
      return true;
    });
  }, [documents, query, kindFilter]);

  function openCreate() {
    setCreateOpen(true);
    setUploadKey('');
    setUploadTitle('');
    setUploadContent('');
    setUploadError(null);
    setUploadNotice(null);
  }

  async function onUpload(event: FormEvent) {
    event.preventDefault();
    if (!projectId || !uploadKey.trim() || !uploadTitle.trim()) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const result = await client.uploadDocument(projectId, {
        key: uploadKey.trim(),
        title: uploadTitle.trim(),
        content: uploadContent,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setCreateOpen(false);
      setUploadNotice(result.changed ? t('documents.updated') : t('documents.created'));
      await load();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setUploadError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setUploading(false);
      }
    }
  }

  async function onImport() {
    if (!projectId) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportNotice(null);
    try {
      const result = await client.importDocuments(projectId, {});
      if (!scopeMatches(scope)) {
        return;
      }
      setImportNotice(
        t('documents.importResult')
          .replace('{created}', String(result.created))
          .replace('{updated}', String(result.updated))
          .replace('{unchanged}', String(result.unchanged)),
      );
      await load();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setImportError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setImporting(false);
      }
    }
  }

  async function handleFiles(files: File[]) {
    setDropNotice(null);
    setDropError(null);
    if (!projectId || files.length === 0) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setDropping(true);
    let created = 0;
    let updated = 0;
    let failed = 0;
    let rejected = 0;
    const errors: string[] = [];
    for (const file of files) {
      if (!TEXT_EXTENSIONS.includes(extensionOf(file.name))) {
        // Бинарные и неподдерживаемые файлы честно отклоняются без запроса.
        rejected += 1;
        continue;
      }
      try {
        const content = await readFileText(file);
        const title = file.name.replace(/\.[^.]+$/, '') || file.name;
        const result = await client.uploadDocument(projectId, {
          key: file.name,
          title,
          content,
        });
        if (result.changed) {
          updated += 1;
        } else {
          created += 1;
        }
      } catch (err) {
        failed += 1;
        errors.push(describeApiError(err, t).message);
      }
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setDropping(false);
    const lines: string[] = [];
    if (created + updated + failed > 0) {
      lines.push(
        t('documents.dropResults')
          .replace('{created}', String(created))
          .replace('{updated}', String(updated))
          .replace('{failed}', String(failed)),
      );
    }
    if (rejected > 0) {
      lines.push(t('documents.binaryRejected'));
    }
    setDropNotice(lines.length > 0 ? lines.join(' ') : null);
    setDropError(errors.length > 0 ? errors.join(' ') : null);
    if (created + updated > 0) {
      await load();
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragOver(false);
    void handleFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  function openDocument(doc: ProjectDocument) {
    navigate(`/documents/${doc.id}`);
  }

  function onRowKeyDown(event: ReactKeyboardEvent, doc: ProjectDocument) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openDocument(doc);
    }
  }

  const filtersActive = kindFilter !== 'all' || query.trim() !== '';

  return (
    <div className="stack documents-page" data-testid="documents-page">
      <div className="row-head">
        <div>
          <h1>{t('documents.title')}</h1>
          <p className="muted">{t('documents.subtitle')}</p>
        </div>
        <div className="row wrap">
          <Button variant="primary" onClick={openCreate}>
            {t('documents.create')}
          </Button>
          <Button pending={importing} onClick={() => void onImport()}>
            {importing ? t('documents.importing') : t('documents.importServer')}
          </Button>
        </div>
      </div>

      <ErrorBanner message={loadError} />
      {importNotice ? (
        <div className="notice" role="status">
          {importNotice}
        </div>
      ) : null}
      <ErrorBanner message={importError} />
      {uploadNotice ? (
        <div className="notice" role="status">
          {uploadNotice}
        </div>
      ) : null}

      <p className="hint">{t('documents.notConnectedNote')}</p>

      <div className="row wrap board-toolbar">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('documents.search')}
          ariaLabel={t('documents.search')}
          clearLabel={t('common.close')}
        />
        <div className="chips" role="group" aria-label={t('documents.kindFilter')}>
          {KIND_FILTERS.map((filter) => (
            <button
              key={filter.id}
              type="button"
              className={cx(
                'chip',
                'chip-btn',
                kindFilter === filter.id && 'chip-active',
              )}
              aria-pressed={kindFilter === filter.id}
              onClick={() => setKindFilter(filter.id)}
            >
              {t(filter.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div
        className={cx('dropzone', dragOver && 'drag-over')}
        data-testid="documents-dropzone"
        onDragOver={(event) => {
          event.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <IconDocuments size={20} />
        <p>{t('documents.dropzone')}</p>
        <p className="hint">{t('documents.dropHint')}</p>
        <label className="btn drop-alternative">
          {dropping ? t('documents.uploading') : t('documents.chooseFiles')}
          <input
            type="file"
            multiple
            className="file-input-hidden"
            aria-label={t('documents.filesAria')}
            onChange={(event) => {
              void handleFiles(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
          />
        </label>
      </div>
      {dropNotice ? (
        <div className="notice" role="status">
          {dropNotice}
        </div>
      ) : null}
      <ErrorBanner message={dropError} />

      {documents === null ? (
        <LoadingState label={t('documents.loading')} />
      ) : visible.length === 0 ? (
        filtersActive ? (
          <EmptyState description={t('documents.emptyFiltered')} />
        ) : (
          <EmptyState description={t('documents.empty')} />
        )
      ) : (
        <ul className="doc-rows">
          {visible.map((doc) => (
            <li key={doc.id}>
              <div
                className="doc-row"
                role="button"
                tabIndex={0}
                aria-label={`${doc.title} (${doc.key})`}
                onClick={() => openDocument(doc)}
                onKeyDown={(event) => onRowKeyDown(event, doc)}
              >
                <span className="doc-row-icon" aria-hidden="true">
                  <IconDocuments size={16} />
                </span>
                <span className="doc-row-main">
                  <span className="doc-row-title">{doc.title}</span>
                  <span className="muted doc-row-key">{doc.key}</span>
                </span>
                <span className="chips">
                  <span className="chip">{t(sourceLabelKey(doc.source_kind))}</span>
                  {doc.kind === 'draft_tz' ? (
                    <span className="chip">{t('documents.kindDraftTz')}</span>
                  ) : null}
                  {doc.latest ? (
                    <span className="chip">v{doc.latest.revision_number}</span>
                  ) : null}
                </span>
                <span className="muted doc-row-date">
                  {formatDate(doc.created_at, lang)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} title={t('documents.create')}>
        <form className="form" onSubmit={onUpload}>
          <ErrorBanner message={uploadError} />
          <FormField label={t('documents.key')} htmlFor="doc-create-key" hint="notes/decision.md">
            <input
              id="doc-create-key"
              value={uploadKey}
              onChange={(event) => setUploadKey(event.target.value)}
              placeholder="notes/decision.md"
              required
              autoFocus
            />
          </FormField>
          <FormField label={t('documents.titleField')} htmlFor="doc-create-title">
            <input
              id="doc-create-title"
              value={uploadTitle}
              onChange={(event) => setUploadTitle(event.target.value)}
              required
            />
          </FormField>
          <FormField label={t('documents.content')} htmlFor="doc-create-content">
            <textarea
              id="doc-create-content"
              value={uploadContent}
              onChange={(event) => setUploadContent(event.target.value)}
              rows={6}
            />
          </FormField>
          <div className="form-actions">
            <Button
              type="submit"
              variant="primary"
              pending={uploading}
              disabled={!uploadKey.trim() || !uploadTitle.trim()}
            >
              {uploading ? t('documents.uploading') : t('documents.submit')}
            </Button>
            <Button onClick={() => setCreateOpen(false)}>{t('common.cancel')}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
