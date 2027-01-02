import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBeforeUnload, useLocation, useNavigate } from 'react-router-dom';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { ErrorBanner } from '../components/ErrorBanner';
import { MarkdownView } from '../components/MarkdownView';
import { describeApiError } from '../api/errors';
import { ApiError } from '../api/client';
import type {
  DocumentCategory,
  DocumentRevisionDetail,
  DocumentRevisionSummary,
  DocumentStatus,
  ProjectDocument,
} from '../api/types';
import { useI18n } from '../i18n';
import {
  Badge,
  Button,
  EmptyState,
  LoadingState,
  SearchInput,
  Tabs,
  Tag,
  cx,
} from '../shared/ui';
import './knowledge.css';

const CATEGORIES: DocumentCategory[] = ['main', 'concept', 'decision', 'reference'];
const STATUSES: DocumentStatus[] = ['draft', 'approved', 'archived'];

const HISTORY_SOURCE_KEYS: Record<string, 'edit' | 'restore' | 'upload' | 'git_import'> = {
  edit: 'edit',
  restore: 'restore',
  upload: 'upload',
  git_import: 'git_import',
};

function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '—';
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

interface EditorState {
  title: string;
  summary: string;
  category: DocumentCategory;
  tags: string;
  content: string;
  links: string[];
  baseRowVersion: number;
}

function editorFromDocument(document: ProjectDocument): EditorState {
  return {
    title: document.title,
    summary: document.summary ?? '',
    category: document.category,
    tags: (document.tags ?? []).join(', '),
    content: document.content ?? '',
    links: (document.links ?? []).map((link) => link.to_document_id),
    baseRowVersion: document.row_version,
  };
}

export interface KnowledgeLibraryProps {
  projectId: string;
  /** Reports unsaved work upward so the mount point can guard project switches. */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * KNOW-04: документ, открытый по прямой ссылке из предложений Даши
   * (?document=<id>). Применяется один раз при изменении; несохранённый текст
   * охраняет обычный confirm выбора документа.
   */
  deepLinkId?: string;
}

/**
 * Библиотека знаний KNOW-02 — единственная реализация логики (список с
 * поиском и фильтрами, карточка, редактор с превью Markdown, связи, история
 * редакций, утверждение/архив, expected_row_version, защита несохранённого
 * текста, guard истории браузера, отбрасывание устаревших ответов, режим
 * только чтения). Монтируется в двух точках: вкладка «Знания» карточки
 * проекта (ProjectKnowledgeTab, projectId из маршрута) и глобальный
 * /knowledge (выбор проекта — Knowledge.tsx). Своего заголовка и выбора
 * проекта компонент не содержит — они принадлежат точке монтирования.
 */
export function KnowledgeLibrary({
  projectId,
  onDirtyChange,
  deepLinkId,
}: KnowledgeLibraryProps) {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();

  const [documents, setDocuments] = useState<ProjectDocument[]>([]);
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'' | DocumentCategory>('');
  const [statusFilter, setStatusFilter] = useState<'' | DocumentStatus>('');
  const [tagsFilter, setTagsFilter] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [listLoading, setListLoading] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<ProjectDocument | null>(null);
  const [revisions, setRevisions] = useState<DocumentRevisionSummary[]>([]);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [tab, setTab] = useState<'document' | 'links' | 'history'>('document');

  const [creating, setCreating] = useState(false);
  const [creatingDirty, setCreatingDirty] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const role = useMemo(() => {
    const membership = session?.memberships?.find(
      (item) =>
        item.scope_kind === 'project' &&
        (item.scope_id === projectId || item.scope_id === null),
    );
    return membership && membership.scope_id === projectId
      ? membership.role
      : null;
  }, [session, projectId]);
  const canManage = role === 'owner' || role === 'admin';
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';
  const dirty = editorDirty || creatingDirty;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const navigate = useNavigate();
  const location = useLocation();
  // KNOW-02.1: never lose unsaved text on in-section switches; leaving the
  // section goes through the document-level click interceptor, the history
  // guard (browser back/forward) and useBeforeUnload below (BrowserRouter is
  // not a data router, so useBlocker is unavailable without changing the
  // routing setup).
  function confirmLeave(): boolean {
    return !dirty || window.confirm(t('knowledge.editor.unsaved'));
  }

  // Changing search/filters reshapes the list and can drop the selected
  // document from it — same unsaved-text risk as switching documents.
  function confirmFilterChange(): boolean {
    return confirmLeave();
  }

  function handleQuery(value: string) {
    if (!confirmFilterChange()) {
      return;
    }
    setQuery(value);
  }

  function handleCategory(value: '' | DocumentCategory) {
    if (!confirmFilterChange()) {
      return;
    }
    setCategoryFilter(value);
  }

  function handleStatus(value: '' | DocumentStatus) {
    if (!confirmFilterChange()) {
      return;
    }
    setStatusFilter(value);
  }

  function handleTags(value: string) {
    if (!confirmFilterChange()) {
      return;
    }
    setTagsFilter(value);
  }

  function handleShowArchived(value: boolean) {
    if (!confirmFilterChange()) {
      return;
    }
    setShowArchived(value);
  }

  function handleSelectDocument(id: string) {
    if (id === selectedId || !confirmLeave()) {
      return;
    }
    setSelectedId(id);
  }

  function toggleCreating() {
    if (creating && creatingDirty && !window.confirm(t('knowledge.editor.unsaved'))) {
      return;
    }
    setCreating((current) => !current);
    setCreatingDirty(false);
  }

  // A projectId change (route-driven in the project card, picker-driven on
  // the global page) starts a clean section: selection and drafts reset.
  useEffect(() => {
    setSelectedId(null);
    setCreating(false);
    setCreatingDirty(false);
    setEditorDirty(false);
  }, [projectId]);

  // KNOW-04: deep link from a Dasha proposal (?document=<id>) opens the
  // document directly; the regular selection confirm guards unsaved text.
  useEffect(() => {
    if (!deepLinkId) {
      return;
    }
    handleSelectDocument(deepLinkId);
    // Only a change of the deep link may move the selection; the guard reads
    // the current render's state.
  }, [deepLinkId]);

  // Leaving the section: SPA navigation happens through <a> links (the
  // sidebar). A capture-phase listener stops them before React Router's own
  // handler and asks for confirmation; on confirm the navigation is repeated
  // through useNavigate.
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handler = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey) {
        return;
      }
      const anchor = (event.target as HTMLElement | null)?.closest?.('a');
      if (!anchor) {
        return;
      }
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href === location.pathname) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (window.confirm(t('knowledge.editor.unsaved'))) {
        setCreatingDirty(false);
        setEditorDirty(false);
        navigate(href);
      }
    };
    document.addEventListener('click', handler, true);
    return () => document.removeEventListener('click', handler, true);
  }, [dirty, location.pathname, navigate, t]);

  // The header project picker switches projects programmatically (a button,
  // not an <a> link), so the click interceptor above never sees it. While
  // dirty, the section also listens for the picker's cancelable
  // apptrek:before-navigate event: an approval clears the dirty flags so the
  // projectId reset effect passes cleanly, a denial cancels the navigation.
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handler = (event: Event) => {
      if (window.confirm(t('knowledge.editor.unsaved'))) {
        setCreatingDirty(false);
        setEditorDirty(false);
      } else {
        event.preventDefault();
      }
    };
    window.addEventListener('apptrek:before-navigate', handler);
    return () => window.removeEventListener('apptrek:before-navigate', handler);
  }, [dirty, t]);

  // Closing or reloading the tab: the browser's own guard.
  useBeforeUnload(
    (event) => {
      if (dirty) {
        event.preventDefault();
      }
    },
    { capture: true },
  );

  // Browser back/forward while dirty: a sentinel history entry is pushed on
  // top of the section; pressing "back" pops it, the user is asked for
  // confirmation — a denial re-pushes the sentinel, an approval continues to
  // the real previous entry. The sentinel keeps the same URL, so React Router
  // re-renders this section either way.
  const dirtyRef = useRef(false);
  const historyGuardRef = useRef(false);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    if (!dirty || historyGuardRef.current) {
      return;
    }
    historyGuardRef.current = true;
    window.history.pushState({ apptrekKnowledgeGuard: true }, '');
    let released = false;
    const onPopState = () => {
      if (released || !dirtyRef.current) {
        // The guard was already released; the popped sentinel entry renders
        // the same section again — nothing to confirm.
        return;
      }
      if (window.confirm(t('knowledge.editor.unsaved'))) {
        released = true;
        historyGuardRef.current = false;
        window.removeEventListener('popstate', onPopState);
        setCreatingDirty(false);
        setEditorDirty(false);
        window.history.back();
      } else {
        window.history.pushState({ apptrekKnowledgeGuard: true }, '');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      historyGuardRef.current = false;
    };
  }, [dirty, t]);

  // KNOW-02.1: ignore stale responses; only the latest request may land.
  const listRequestRef = useRef(0);
  const loadList = useCallback(
    async (
      targetProjectId: string,
      params: { query: string; category: string; tags: string[] },
    ) => {
      const request = ++listRequestRef.current;
      if (!targetProjectId) {
        setDocuments([]);
        setListLoading(false);
        return;
      }
      setListLoading(true);
      try {
        const loaded = await client.listDocuments(targetProjectId, {
          query: params.query || undefined,
          category:
            params.category === '' ? undefined : (params.category as DocumentCategory),
          tags: params.tags.length > 0 ? params.tags : undefined,
        });
        if (listRequestRef.current !== request) {
          return;
        }
        setDocuments(loaded);
        setSelectedId((current) =>
          current && loaded.some((document) => document.id === current)
            ? current
            : null,
        );
      } catch (err) {
        if (listRequestRef.current !== request) {
          return;
        }
        setError(describeApiError(err, t).message);
      } finally {
        if (listRequestRef.current === request) {
          setListLoading(false);
        }
      }
    },
    [client, t],
  );

  // Debounced server search on query/category/tag changes.
  const searchRef = useRef({ query: '', category: '', tags: [] as string[] });
  useEffect(() => {
    const tags = parseTags(tagsFilter);
    searchRef.current = { query: query.trim(), category: categoryFilter, tags };
    // KNOW-02.1: invalidate in-flight list requests immediately on any
    // parameter change, not only after the debounced reload fires.
    listRequestRef.current++;
    const timer = setTimeout(() => {
      void loadList(projectId, searchRef.current);
    }, 300);
    return () => clearTimeout(timer);
  }, [projectId, query, categoryFilter, tagsFilter, loadList]);

  const reloadList = useCallback(
    () => loadList(projectId, searchRef.current),
    [loadList, projectId],
  );

  const docRequestRef = useRef(0);
  const openDocument = useCallback(
    async (documentId: string) => {
      const request = ++docRequestRef.current;
      setDetailError(null);
      setNotice(null);
      setTab('document');
      try {
        const [document, history] = await Promise.all([
          client.getDocument(documentId),
          client.listDocumentRevisions(documentId),
        ]);
        if (docRequestRef.current !== request) {
          return;
        }
        setSelected(document);
        setRevisions(history);
      } catch (err) {
        if (docRequestRef.current !== request) {
          return;
        }
        setSelected(null);
        setDetailError(describeApiError(err, t).message);
      }
    },
    [client, t],
  );

  useEffect(() => {
    if (!selectedId) {
      // KNOW-02.1: a cleared selection (project switch, document removed from
      // the filtered list) invalidates any in-flight card request.
      docRequestRef.current++;
      setSelected(null);
      setRevisions([]);
      return;
    }
    void openDocument(selectedId);
  }, [selectedId, openDocument]);

  const visibleDocuments = useMemo(() => {
    return documents.filter((document) => {
      if (!showArchived && document.status === 'archived') {
        return false;
      }
      if (statusFilter && document.status !== statusFilter) {
        return false;
      }
      return true;
    });
  }, [documents, showArchived, statusFilter]);

  if (!projectId) {
    return (
      <div className="stack">
        <ErrorBanner message={error} />
        <EmptyState description={t('knowledge.noProjects')} />
      </div>
    );
  }

  return (
    <div className="stack">
      <ErrorBanner message={error} />
      <ErrorBanner message={detailError} />
      {importNotice ? <div className="notice">{importNotice}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}

      <div className="knowledge-layout">
        <KnowledgeList
          documents={visibleDocuments}
          loading={listLoading}
          query={query}
          onQuery={handleQuery}
          categoryFilter={categoryFilter}
          onCategory={handleCategory}
          statusFilter={statusFilter}
          onStatus={handleStatus}
          tagsFilter={tagsFilter}
          onTags={handleTags}
          showArchived={showArchived}
          onShowArchived={handleShowArchived}
          selectedId={selectedId}
          onSelect={handleSelectDocument}
          canWrite={canWrite}
          onImport={async () => {
            setImporting(true);
            setImportNotice(null);
            setError(null);
            try {
              const result = await client.importDocuments(projectId, {});
              setImportNotice(
                t('knowledge.importResult')
                  .replace('{created}', String(result.created))
                  .replace('{updated}', String(result.updated))
                  .replace('{unchanged}', String(result.unchanged)),
              );
              await reloadList();
            } catch (err) {
              setError(describeApiError(err, t).message);
            } finally {
              setImporting(false);
            }
          }}
          importing={importing}
          onCreate={toggleCreating}
        />
        <div className="stack">
          {creating ? (
            <CreateDocumentPanel
              projectId={projectId}
              onClose={() => {
                if (
                  creatingDirty &&
                  !window.confirm(t('knowledge.editor.unsaved'))
                ) {
                  return;
                }
                setCreating(false);
                setCreatingDirty(false);
              }}
              onDirtyChange={setCreatingDirty}
              onCreated={async (document) => {
                setCreating(false);
                setCreatingDirty(false);
                await reloadList();
                setSelectedId(document.id);
              }}
            />
          ) : null}
          {selected ? (
            <DocumentCard
              document={selected}
              documents={documents}
              revisions={revisions}
              tab={tab}
              onTab={setTab}
              canManage={canManage}
              canWrite={canWrite}
              onDirtyChange={setEditorDirty}
              onChanged={async (document, updated) => {
                setSelected(document);
                setRevisions(await client.listDocumentRevisions(document.id));
                setNotice(updated ? t('knowledge.saved') : null);
                await reloadList();
              }}
              onError={setDetailError}
              onReload={() => openDocument(selected.id)}
            />
          ) : (
            <EmptyState description={t('knowledge.selectDocument')} />
          )}
        </div>
      </div>
    </div>
  );
}

interface KnowledgeListProps {
  documents: ProjectDocument[];
  loading: boolean;
  query: string;
  onQuery: (value: string) => void;
  categoryFilter: '' | DocumentCategory;
  onCategory: (value: '' | DocumentCategory) => void;
  statusFilter: '' | DocumentStatus;
  onStatus: (value: '' | DocumentStatus) => void;
  tagsFilter: string;
  onTags: (value: string) => void;
  showArchived: boolean;
  onShowArchived: (value: boolean) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onImport: () => void | Promise<void>;
  importing: boolean;
  onCreate: () => void;
  canWrite: boolean;
}

function KnowledgeList(props: KnowledgeListProps) {
  const { t } = useI18n();
  const {
    documents,
    loading,
    query,
    onQuery,
    categoryFilter,
    onCategory,
    statusFilter,
    onStatus,
    tagsFilter,
    onTags,
    showArchived,
    onShowArchived,
    selectedId,
    onSelect,
    onImport,
    importing,
    onCreate,
    canWrite,
  } = props;

  return (
    <aside className="card knowledge-list">
      <div className="row-head">
        <h3>{t('knowledge.list')}</h3>
        {canWrite ? (
          <Button disabled={importing} onClick={() => void onImport()}>
            {importing ? t('knowledge.importing') : t('knowledge.import')}
          </Button>
        ) : null}
      </div>
      <div className="stack knowledge-filters">
        <label className="field">
          <span>{t('knowledge.search')}</span>
          <SearchInput
            value={query}
            onChange={onQuery}
            placeholder="Markdown"
            ariaLabel={t('knowledge.search')}
            clearLabel={t('common.close')}
          />
        </label>
        <label className="field">
          <span>{t('knowledge.category.all')}</span>
          <select
            value={categoryFilter}
            onChange={(event) =>
              onCategory(event.target.value as '' | DocumentCategory)
            }
          >
            <option value="">{t('knowledge.category.all')}</option>
            {CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {t(`knowledge.category.${category}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('knowledge.status.all')}</span>
          <select
            value={statusFilter}
            onChange={(event) =>
              onStatus(event.target.value as '' | DocumentStatus)
            }
          >
            <option value="">{t('knowledge.status.all')}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(`knowledge.status.${status}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('knowledge.tagsFilter')}</span>
          <input
            value={tagsFilter}
            onChange={(event) => onTags(event.target.value)}
            placeholder="api, net"
          />
        </label>
        <label className="field checkbox-field">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => onShowArchived(event.target.checked)}
          />
          <span>{t('knowledge.showArchived')}</span>
        </label>
        {canWrite ? (
          <Button variant="primary" onClick={onCreate}>
            {t('knowledge.create.title')}
          </Button>
        ) : null}
      </div>
      {loading ? (
        <LoadingState label={t('common.loading')} />
      ) : documents.length === 0 ? (
        <EmptyState description={t('knowledge.empty')} />
      ) : (
        <ul className="event-list">
          {documents.map((document) => (
            <li key={document.id}>
              <button
                type="button"
                className={cx(
                  'nav-item',
                  'knowledge-item',
                  document.id === selectedId && 'active',
                )}
                onClick={() => onSelect(document.id)}
              >
                <span className="label">{document.title}</span>
                <span className="muted">{document.summary || document.key}</span>
                <span className="muted knowledge-updated">
                  {t('knowledge.updated')}:{' '}
                  {document.updated_at
                    ? new Date(document.updated_at).toLocaleString()
                    : '—'}
                </span>
                <span className="chips">
                  <Tag>{t(`knowledge.category.${document.category}`)}</Tag>
                  <Badge className={`chip-status-${document.status}`}>
                    {t(`knowledge.status.${document.status}`)}
                  </Badge>
                  <Badge>v{document.latest?.revision_number ?? '—'}</Badge>
                </span>
                {document.tags.length > 0 ? (
                  <span className="chips">
                    {document.tags.map((tag) => (
                      <Tag key={tag} className="chip-tag">
                        {tag}
                      </Tag>
                    ))}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

interface CreateDocumentPanelProps {
  projectId: string;
  onClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onCreated: (document: ProjectDocument) => void | Promise<void>;
}

function CreateDocumentPanel({
  projectId,
  onClose,
  onDirtyChange,
  onCreated,
}: CreateDocumentPanelProps) {
  const { t } = useI18n();
  const client = useApiClient();
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [category, setCategory] = useState<DocumentCategory>('main');
  const [tags, setTags] = useState('');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // KNOW-02.1: the creation form holds unsaved work too — report it upward so
  // switches, close and navigation ask for confirmation.
  const isDirty =
    key !== '' ||
    title !== '' ||
    summary !== '' ||
    category !== 'main' ||
    tags !== '' ||
    content !== '';
  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  async function onFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    const text = await file.text();
    setContent(text);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.md$/i, ''));
    }
    if (!key.trim()) {
      setKey(`uploaded/${file.name}`);
    }
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!key.trim() || !title.trim()) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await client.uploadDocument(projectId, {
        key: key.trim(),
        title: title.trim(),
        content,
        category,
        summary: summary.trim() || null,
        tags: parseTags(tags),
      });
      setKey('');
      setTitle('');
      setSummary('');
      setTags('');
      setContent('');
      await onCreated(result.document);
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card knowledge-create">
      <div className="row-head">
        <h3>{t('knowledge.create.title')}</h3>
        <Button onClick={onClose}>×</Button>
      </div>
      <ErrorBanner message={error} />
      <form className="form" onSubmit={onSubmit}>
        <label className="field">
          <span>{t('knowledge.create.key')}</span>
          <input
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder="notes/idea.md"
            required
          />
        </label>
        <label className="field">
          <span>{t('knowledge.editor.title')}</span>
          <input value={title} onChange={(event) => setTitle(event.target.value)} required />
        </label>
        <label className="field">
          <span>{t('knowledge.category.all')}</span>
          <select
            value={category}
            onChange={(event) => setCategory(event.target.value as DocumentCategory)}
          >
            {CATEGORIES.map((item) => (
              <option key={item} value={item}>
                {t(`knowledge.category.${item}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('knowledge.create.summary')}</span>
          <textarea
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            rows={2}
          />
        </label>
        <label className="field">
          <span>{t('knowledge.create.tags')}</span>
          <input value={tags} onChange={(event) => setTags(event.target.value)} />
        </label>
        <label className="field">
          <span>{t('knowledge.editor.content')}</span>
          <textarea
            value={content}
            onChange={(event) => setContent(event.target.value)}
            rows={8}
          />
        </label>
        <label className="field">
          <span>{t('knowledge.create.file')}</span>
          <input
            type="file"
            accept=".md,.markdown,text/markdown,text/plain"
            onChange={(event) => void onFile(event)}
          />
        </label>
        <Button
          type="submit"
          variant="primary"
          pending={saving}
          disabled={!key.trim() || !title.trim()}
        >
          {saving ? t('knowledge.create.saving') : t('knowledge.create.submit')}
        </Button>
      </form>
    </section>
  );
}

interface DocumentCardProps {
  document: ProjectDocument;
  documents: ProjectDocument[];
  revisions: DocumentRevisionSummary[];
  tab: 'document' | 'links' | 'history';
  onTab: (tab: 'document' | 'links' | 'history') => void;
  canManage: boolean;
  canWrite: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onChanged: (
    document: ProjectDocument,
    updated: boolean,
  ) => void | Promise<void>;
  onError: (message: string | null) => void;
  onReload: () => void | Promise<void>;
}

function DocumentCard(props: DocumentCardProps) {
  const { t } = useI18n();
  const client = useApiClient();
  const {
    document,
    documents,
    revisions,
    tab,
    onTab,
    canManage,
    canWrite,
    onDirtyChange,
    onChanged,
    onError,
    onReload,
  } = props;

  const [editing, setEditing] = useState(false);

  const [editor, setEditor] = useState<EditorState>(() =>
    editorFromDocument(document),
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const [historyRevision, setHistoryRevision] = useState<{
    number: number;
    detail: DocumentRevisionDetail;
  } | null>(null);
  const [linkTarget, setLinkTarget] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    setEditor(editorFromDocument(document));
    setDirty(false);
    setEditing(false);
    setPreview(false);
    setHistoryRevision(null);
    setConflict(false);
  }, [document]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  function updateEditor(patch: Partial<EditorState>) {
    setEditor((current) => ({ ...current, ...patch }));
    setDirty(true);
  }

  function startEditing() {
    setEditor(editorFromDocument(document));
    setDirty(false);
    setConflict(false);
    setEditing(true);
    onTab('document');
  }

  function requestCloseEditor() {
    if (dirty && !window.confirm(t('knowledge.editor.unsaved'))) {
      return;
    }
    setEditing(false);
    setDirty(false);
  }

  async function saveEditor() {
    setSaving(true);
    onError(null);
    try {
      const contentChanged =
        editor.content !== (document.content ?? '') &&
        document.source_kind === 'upload';
      const result = await client.updateDocument(document.id, {
        title: editor.title.trim() || document.title,
        summary: editor.summary.trim() || null,
        category: editor.category,
        tags: parseTags(editor.tags),
        links: editor.links,
        content: contentChanged ? editor.content : undefined,
        expected_row_version: editor.baseRowVersion,
      });
      setDirty(false);
      setEditing(false);
      await onChanged(result.document, result.changed);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        onError(null);
      } else {
        onError(describeApiError(err, t).message);
      }
    } finally {
      setSaving(false);
    }
  }

  async function runStatus(action: 'approve' | 'archive') {
    setActionBusy(true);
    onError(null);
    try {
      const request = action === 'approve'
        ? client.approveDocument(document.id, {
            expected_row_version: document.row_version,
          })
        : client.archiveDocument(document.id, {
            expected_row_version: document.row_version,
          });
      const result = await request;
      await onChanged(result.document, false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        await onReload();
      } else {
        onError(describeApiError(err, t).message);
      }
    } finally {
      setActionBusy(false);
    }
  }

  async function openRevision(number: number) {
    onError(null);
    try {
      const detail = await client.getDocumentRevision(document.id, number);
      setHistoryRevision({ number, detail });
    } catch (err) {
      onError(describeApiError(err, t).message);
    }
  }

  async function restoreRevision(number: number) {
    if (!window.confirm(t('knowledge.history.restoreConfirm'))) {
      return;
    }
    setActionBusy(true);
    onError(null);
    try {
      const result = await client.restoreDocumentRevision(document.id, number, {
        expected_row_version: document.row_version,
      });
      setHistoryRevision(null);
      await onChanged(result.document, true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        await onReload();
      } else {
        onError(describeApiError(err, t).message);
      }
    } finally {
      setActionBusy(false);
    }
  }

  async function replaceLinks(next: string[]) {
    setActionBusy(true);
    onError(null);
    try {
      const result = await client.updateDocument(document.id, {
        links: next,
        expected_row_version: document.row_version,
      });
      await onChanged(result.document, true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        await onReload();
      } else {
        onError(describeApiError(err, t).message);
      }
    } finally {
      setActionBusy(false);
    }
  }

  const currentRevision = document.latest?.revision_number ?? null;
  const linkTitles = new Map(
    documents.map((item) => [item.id, item.title] as const),
  );
  const linkedIds = new Set(editor.links);

  return (
    <section className="card knowledge-card">
      <div className="row-head">
        <div>
          <h3>{document.title}</h3>
          <div className="chips">
            <Tag>{t(`knowledge.category.${document.category}`)}</Tag>
            <Badge className={`chip-status-${document.status}`}>
              {t(`knowledge.status.${document.status}`)}
            </Badge>
            <Badge>
              {t('knowledge.revision')} v{currentRevision ?? '—'}
            </Badge>
            <Badge>
              {t('knowledge.source')}:{' '}
              {document.source_kind === 'git_import'
                ? t('knowledge.source.git')
                : t('knowledge.source.upload')}
            </Badge>
          </div>
        </div>
        <div className="controls">
          {canManage && document.status === 'draft' ? (
            <Button
              variant="primary"
              pending={actionBusy}
              onClick={() => void runStatus('approve')}
            >
              {t('knowledge.approve')}
            </Button>
          ) : null}
          {canManage && document.status !== 'archived' ? (
            <Button
              pending={actionBusy}
              onClick={() => void runStatus('archive')}
            >
              {t('knowledge.archive')}
            </Button>
          ) : null}
          {canWrite && !editing ? (
            <Button
              onClick={startEditing}
              disabled={document.status === 'archived'}
            >
              {t('knowledge.edit')}
            </Button>
          ) : null}
        </div>
      </div>
      {conflict ? (
        <div className="notice notice-conflict">
          <span>{t('knowledge.conflict')}</span>
          <Button onClick={() => void onReload()}>
            {t('knowledge.conflict.reload')}
          </Button>
        </div>
      ) : null}

      <Tabs
        tabs={[
          { id: 'document', label: t('knowledge.tab.document') },
          { id: 'links', label: t('knowledge.tab.links') },
          { id: 'history', label: t('knowledge.tab.history') },
        ]}
        active={tab}
        onChange={(id) => onTab(id as 'document' | 'links' | 'history')}
        ariaLabel={t('knowledge.tabsAria')}
      />

      {tab === 'document' ? (
        editing ? (
          <div className="stack knowledge-editor">
            {document.source_kind === 'git_import' ? (
              <div className="notice">{t('knowledge.edit.readonly')}</div>
            ) : null}
            {dirty && document.status === 'approved' ? (
              <div className="notice">{t('knowledge.backToDraft')}</div>
            ) : null}
            <label className="field">
              <span>{t('knowledge.editor.title')}</span>
              <input
                value={editor.title}
                onChange={(event) => updateEditor({ title: event.target.value })}
              />
            </label>
            <label className="field">
              <span>{t('knowledge.create.summary')}</span>
              <textarea
                value={editor.summary}
                onChange={(event) => updateEditor({ summary: event.target.value })}
                rows={2}
              />
            </label>
            <div className="knowledge-editor-row">
              <label className="field">
                <span>{t('knowledge.category.all')}</span>
                <select
                  value={editor.category}
                  onChange={(event) =>
                    updateEditor({ category: event.target.value as DocumentCategory })
                  }
                >
                  {CATEGORIES.map((item) => (
                    <option key={item} value={item}>
                      {t(`knowledge.category.${item}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{t('knowledge.create.tags')}</span>
                <input
                  value={editor.tags}
                  onChange={(event) => updateEditor({ tags: event.target.value })}
                />
              </label>
            </div>
            <div className="row-head">
              <Tabs
                tabs={[
                  { id: 'write', label: t('knowledge.editor.write') },
                  { id: 'preview', label: t('knowledge.editor.preview') },
                ]}
                active={preview ? 'preview' : 'write'}
                onChange={(id) => setPreview(id === 'preview')}
                ariaLabel={t('knowledge.editor.viewAria')}
              />
              <div className="controls">
                <Button onClick={requestCloseEditor}>×</Button>
                <Button
                  variant="primary"
                  pending={saving}
                  disabled={!dirty}
                  onClick={() => void saveEditor()}
                >
                  {saving ? t('knowledge.editor.saving') : t('knowledge.editor.save')}
                </Button>
              </div>
            </div>
            {preview ? (
              <MarkdownView source={editor.content} />
            ) : (
              <textarea
                className="knowledge-content-editor"
                value={editor.content}
                onChange={(event) => updateEditor({ content: event.target.value })}
                rows={18}
                disabled={document.source_kind === 'git_import'}
                spellCheck={false}
              />
            )}
          </div>
        ) : (
          <div className="stack">
            <p className="muted">
              {document.summary || t('knowledge.noSummary')}
            </p>
            {document.tags.length > 0 ? (
              <div className="chips">
                {document.tags.map((tag) => (
                  <Tag key={tag} className="chip-tag">
                    {tag}
                  </Tag>
                ))}
              </div>
            ) : null}
            <dl className="knowledge-meta">
              <div>
                <dt>{t('knowledge.author')}</dt>
                <dd>{shortId(document.created_by)}</dd>
              </div>
              <div>
                <dt>{t('knowledge.created')}</dt>
                <dd>
                  {document.created_at
                    ? new Date(document.created_at).toLocaleString()
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>{t('knowledge.updated')}</dt>
                <dd>
                  {document.updated_at
                    ? new Date(document.updated_at).toLocaleString()
                    : '—'}
                </dd>
              </div>
            </dl>
            <MarkdownView source={document.content ?? ''} />
          </div>
        )
      ) : null}

      {tab === 'links' ? (
        <div className="stack">
          {(document.links ?? []).length === 0 ? (
            <p className="muted">{t('knowledge.noLinks')}</p>
          ) : (
            <ul className="event-list">
              {(document.links ?? []).map((link) => (
                <li key={link.to_document_id} className="spec-item">
                  <div className="spec-head">
                    <strong>{linkTitles.get(link.to_document_id) ?? shortId(link.to_document_id)}</strong>
                    {canWrite && !editing ? (
                      <Button
                        pending={actionBusy}
                        onClick={() =>
                          void replaceLinks(
                            (document.links ?? [])
                              .map((item) => item.to_document_id)
                              .filter((id) => id !== link.to_document_id),
                          )
                        }
                      >
                        {t('knowledge.removeLink')}
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {canWrite && !editing ? (
            <div className="knowledge-link-add">
              <label className="field">
                <span>{t('knowledge.addLink')}</span>
                <select
                  value={linkTarget}
                  onChange={(event) => setLinkTarget(event.target.value)}
                >
                  <option value="">—</option>
                  {documents
                    .filter(
                      (item) =>
                        item.id !== document.id && !linkedIds.has(item.id),
                    )
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title} ({item.key})
                      </option>
                    ))}
                </select>
              </label>
              <Button
                disabled={!linkTarget || actionBusy}
                onClick={() => {
                  void replaceLinks([
                    ...(document.links ?? []).map((item) => item.to_document_id),
                    linkTarget,
                  ]);
                  setLinkTarget('');
                }}
              >
                {t('knowledge.addLinkButton')}
              </Button>
            </div>
          ) : (
            <p className="muted">{t('knowledge.linksDuringEdit')}</p>
          )}
        </div>
      ) : null}

      {tab === 'history' ? (
        <div className="stack">
          {revisions.length === 0 ? (
            <p className="muted">{t('knowledge.history.empty')}</p>
          ) : (
            <ul className="spec-list">
              {revisions.map((revision) => (
                <li key={revision.id} className="spec-item">
                  <div className="spec-head">
                    <strong>
                      v{revision.revision_number}
                      {revision.revision_number === currentRevision ? (
                        <Badge>{t('knowledge.history.current')}</Badge>
                      ) : null}
                    </strong>
                    <span className="muted">
                      {revision.created_at
                        ? new Date(revision.created_at).toLocaleString()
                        : '—'}
                    </span>
                  </div>
                  <div className="event-meta muted">
                    {t('knowledge.author')}: {shortId(revision.created_by)} ·{' '}
                    {t('knowledge.source')}:{' '}
                    {HISTORY_SOURCE_KEYS[revision.source]
                      ? t(
                          `knowledge.history.source.${HISTORY_SOURCE_KEYS[revision.source]}`,
                        )
                      : revision.source}
                  </div>
                  <div className="controls">
                    <Button onClick={() => void openRevision(revision.revision_number)}>
                      {t('knowledge.history.view')}
                    </Button>
                    {canWrite &&
                    revision.revision_number !== currentRevision &&
                    document.source_kind === 'upload' ? (
                      <Button
                        pending={actionBusy}
                        onClick={() =>
                          void restoreRevision(revision.revision_number)
                        }
                      >
                        {t('knowledge.history.restore')}
                      </Button>
                    ) : null}
                  </div>
                  {historyRevision?.number === revision.revision_number ? (
                    <MarkdownView source={historyRevision.detail.content} />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
