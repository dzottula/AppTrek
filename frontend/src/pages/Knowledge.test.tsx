import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { ApiError } from '../api/client';
import type { ProjectDocument } from '../api/types';
import { makeApi, makeDocument, makeProject, testMe } from '../test-utils';

function sessionWithRole(role: string) {
  return {
    ...testMe,
    memberships: [
      { scope_kind: 'project', scope_id: 'p1', role },
      { scope_kind: 'project', scope_id: 'p2', role },
    ],
  };
}

function renderKnowledge(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/knowledge']}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

function conflictError(): ApiError {
  return new ApiError(409, 'document_conflict', 'conflict');
}

function knowledgeDocument(
  overrides: Partial<ReturnType<typeof makeDocument>> = {},
) {
  return makeDocument({
    title: 'Gateway decision',
    summary: 'Про шлюз',
    category: 'decision',
    status: 'draft',
    tags: ['net'],
    content: '# Решение\n\nТекст **жирный**.',
    row_version: 3,
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
});

describe('knowledge library', () => {
  it('shows the document list with catalog metadata and hides archived by default', async () => {
    const archived = makeDocument({
      id: 'doc2',
      key: 'docs/old.md',
      title: 'Old decision',
      status: 'archived',
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([knowledgeDocument(), archived]),
      getDocument: vi.fn().mockResolvedValue(knowledgeDocument()),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);

    expect(
      await screen.findByRole('heading', { name: ru['knowledge.title'] }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Gateway decision')).toBeInTheDocument();
    expect(screen.queryByText('Old decision')).not.toBeInTheDocument();

    await userEvent.setup().click(
      screen.getByLabelText(ru['knowledge.showArchived']),
    );
    expect(await screen.findByText('Old decision')).toBeInTheDocument();
  });

  it('passes search, category and tag filters to the API', async () => {
    const listDocuments = vi.fn().mockResolvedValue([]);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments,
      getDocument: vi.fn().mockResolvedValue(knowledgeDocument()),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);

    const user = userEvent.setup();
    await screen.findByRole('heading', { name: ru['knowledge.title'] });
    await user.type(screen.getByPlaceholderText('Markdown'), 'шлюз');
    await user.selectOptions(
      screen.getByLabelText(ru['knowledge.category.all']),
      'decision',
    );
    await user.type(screen.getByLabelText(ru['knowledge.tagsFilter']), 'net');

    await waitFor(() =>
      expect(listDocuments).toHaveBeenLastCalledWith('p1', {
        query: 'шлюз',
        category: 'decision',
        tags: ['net'],
      }),
    );
  });

  it('creates a document and opens it', async () => {
    const created = knowledgeDocument();
    const uploadDocument = vi.fn().mockResolvedValue({
      document: created,
      changed: true,
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([created]),
      uploadDocument,
      getDocument: vi.fn().mockResolvedValue(created),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.create.title'] }),
    );
    await user.type(
      screen.getByPlaceholderText('notes/idea.md'),
      'notes/idea.md',
    );
    await user.type(
      screen.getAllByLabelText(ru['knowledge.editor.title'])[0],
      'Новая идея',
    );
    await user.type(
      screen.getAllByLabelText(ru['knowledge.create.summary'])[0],
      'Кратко',
    );
    await user.click(
      screen.getByRole('button', { name: ru['knowledge.create.submit'] }),
    );

    await waitFor(() => expect(uploadDocument).toHaveBeenCalledTimes(1));
    expect(uploadDocument).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        key: 'notes/idea.md',
        title: 'Новая идея',
        category: 'main',
        tags: [],
      }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Gateway decision' }),
    ).toBeInTheDocument();
  });

  it('saves metadata edits with expected_row_version', async () => {
    const document = knowledgeDocument();
    const updateDocument = vi.fn().mockResolvedValue({
      document,
      changed: false,
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
      updateDocument,
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaries = screen.getAllByLabelText(ru['knowledge.create.summary']);
    await user.clear(summaries[summaries.length - 1]);
    await user.type(summaries[summaries.length - 1], 'Обновлено');
    await user.click(
      screen.getByRole('button', { name: ru['knowledge.editor.save'] }),
    );

    await waitFor(() => expect(updateDocument).toHaveBeenCalledTimes(1));
    expect(updateDocument).toHaveBeenCalledWith(
      'doc1',
      expect.objectContaining({
        summary: 'Обновлено',
        expected_row_version: 3,
      }),
    );
  });

  it('keeps the editor text and offers a reload on a 409 conflict', async () => {
    const document = knowledgeDocument();
    const updateDocument = vi.fn().mockRejectedValue(conflictError());
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
      updateDocument,
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryFields = screen.getAllByLabelText(
      ru['knowledge.create.summary'],
    ) as HTMLTextAreaElement[];
    const summaryField = summaryFields[summaryFields.length - 1];
    await user.clear(summaryField);
    await user.type(summaryField, 'Мои правки при конфликте');
    await user.click(
      screen.getByRole('button', { name: ru['knowledge.editor.save'] }),
    );

    expect(
      await screen.findByText(ru['knowledge.conflict']),
    ).toBeInTheDocument();
    // The user's text is still in the editor, not lost.
    const editorFields = screen.getAllByLabelText(
      ru['knowledge.create.summary'],
    ) as HTMLTextAreaElement[];
    expect(editorFields[editorFields.length - 1].value).toBe(
      'Мои правки при конфликте',
    );
    expect(
      screen.getByRole('button', { name: ru['knowledge.conflict.reload'] }),
    ).toBeInTheDocument();
    expect(updateDocument).toHaveBeenCalledTimes(1);
  });

  it('offers lifecycle actions to the owner but not to a viewer', async () => {
    const document = knowledgeDocument();
    const ownerClient = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    const { unmount } = renderKnowledge(ownerClient);
    await userEvent.setup().click(await screen.findByText('Gateway decision'));
    expect(
      await screen.findByRole('button', { name: ru['knowledge.approve'] }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['knowledge.archive'] }),
    ).toBeInTheDocument();
    unmount();

    const viewerClient = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('viewer')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(viewerClient);
    await userEvent.setup().click(await screen.findByText('Gateway decision'));
    await screen.findByRole('heading', { name: 'Gateway decision' });
    expect(
      screen.queryByRole('button', { name: ru['knowledge.approve'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.archive'] }),
    ).not.toBeInTheDocument();
  });

  it('renders the document content as markdown and opens a revision', async () => {
    const document = knowledgeDocument();
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([
        {
          id: 'dr1',
          document_id: 'doc1',
          revision_number: 1,
          sha256: 'a'.repeat(64),
          source: 'upload',
          created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          created_at: '2026-01-01T00:00:00+00:00',
        },
      ]),
      getDocumentRevision: vi.fn().mockResolvedValue({
        id: 'dr1',
        document_id: 'doc1',
        revision_number: 1,
        sha256: 'a'.repeat(64),
        source: 'upload',
        created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        created_at: '2026-01-01T00:00:00+00:00',
        content: '# Старая редакция',
      }),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    expect(await screen.findByText('Решение')).toBeInTheDocument();
    expect(screen.getByText('жирный').tagName).toBe('STRONG');

    await user.click(
      screen.getByRole('tab', { name: ru['knowledge.tab.history'] }),
    );
    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.history.view'] }),
    );
    expect(await screen.findByText('Старая редакция')).toBeInTheDocument();
  });

  it('restores a revision after confirmation', async () => {
    const document = knowledgeDocument({
      latest: {
        id: 'dr2',
        document_id: 'doc1',
        revision_number: 2,
        sha256: 'b'.repeat(64),
        source: 'edit',
        created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        created_at: '2026-01-02T00:00:00+00:00',
      },
    });
    const restoreSpy = vi
      .spyOn(window, 'confirm')
      .mockReturnValue(true);
    const restoreDocumentRevision = vi.fn().mockResolvedValue({
      document,
      revision: {
        id: 'dr2',
        document_id: 'doc1',
        revision_number: 4,
        sha256: 'a'.repeat(64),
        source: 'restore',
        created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        created_at: '2026-01-01T00:00:00+00:00',
        content: '# Старая редакция',
      },
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([
        {
          id: 'dr1',
          document_id: 'doc1',
          revision_number: 1,
          sha256: 'a'.repeat(64),
          source: 'upload',
          created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          created_at: '2026-01-01T00:00:00+00:00',
        },
      ]),
      restoreDocumentRevision,
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(
      await screen.findByText('Gateway decision', {}, { timeout: 2000 }),
    );

    await screen.findByText('Решение', {}, { timeout: 2000 });
    await user.click(
      screen.getByRole('tab', { name: ru['knowledge.tab.history'] }),
    );
    await user.click(
      await screen.findByRole(
        'button',
        { name: ru['knowledge.history.restore'] },
        { timeout: 2000 },
      ),
    );

    await waitFor(() => expect(restoreSpy).toHaveBeenCalled());
    await waitFor(() => expect(restoreDocumentRevision).toHaveBeenCalled());
    expect(restoreDocumentRevision).toHaveBeenCalledWith(
      'doc1',
      1,
      { expected_row_version: 3 },
    );
    restoreSpy.mockRestore();
  });
});

// --- KNOW-02.1: защита несохранённого текста, устаревшие ответы, права ---


describe('knowledge unsaved-work guard (KNOW-02.1)', () => {
  it('asks for confirmation when switching documents with unsaved edits', async () => {
    const document = knowledgeDocument();
    const other = knowledgeDocument({
      id: 'doc2',
      key: 'docs/other.md',
      title: 'Другой документ',
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document, other]),
      getDocument: vi.fn((documentId: string) =>
        Promise.resolve(documentId === 'doc1' ? document : other),
      ),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
      updateDocument: vi.fn(),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Черновик правки');

    // Denied confirmation keeps the editor open with the user's text.
    await user.click(await screen.findByText('Другой документ'));
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    expect(
      screen.queryByRole('heading', { name: 'Другой документ' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: ru['knowledge.editor.save'] }),
    ).toBeInTheDocument();
    expect(
      (
        screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
      )[0].value,
    ).toContain('Черновик правки');

    // Accepted confirmation switches to the other document.
    confirmSpy.mockReturnValue(true);
    await user.click(await screen.findByText('Другой документ'));
    expect(
      await screen.findByRole('heading', { name: 'Другой документ' }),
    ).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('asks for confirmation when leaving the section with unsaved edits', async () => {
    const document = knowledgeDocument();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));
    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Незавершённая правка');

    // A sidebar link click is intercepted; a denied confirmation keeps the user here.
    await user.click(screen.getByRole('link', { name: ru['nav.home'] }));
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    expect(
      screen.getByRole('heading', { name: ru['knowledge.title'] }),
    ).toBeInTheDocument();

    // An accepted confirmation leaves the section (main lands on the global
    // overview: its pulse marker proves the navigation happened).
    confirmSpy.mockReturnValue(true);
    await user.click(screen.getByRole('link', { name: ru['nav.home'] }));
    expect(await screen.findByText(ru['go.pulseNotConnected'])).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: ru['knowledge.title'] }),
    ).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('asks for confirmation when closing the creation form with a draft', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([]),
      uploadDocument: vi.fn(),
      getDocument: vi.fn().mockResolvedValue(knowledgeDocument()),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.create.title'] }),
    );
    await user.type(screen.getByPlaceholderText('notes/idea.md'), 'notes/draft.md');
    await user.click(
      screen.getByRole('button', { name: ru['knowledge.create.title'] }),
    );
    // The toggle is a no-op while the form has unsaved content.
    expect(
      screen.getByPlaceholderText('notes/idea.md'),
    ).toBeInTheDocument();
    confirmSpy.mockReturnValue(true);
    await user.click(
      screen.getByRole('button', { name: ru['knowledge.create.title'] }),
    );
    expect(
      screen.queryByPlaceholderText('notes/idea.md'),
    ).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });
});


describe('knowledge stale responses (KNOW-02.1)', () => {
  it('ignores a stale list response after switching projects', async () => {
    const staleDocument = knowledgeDocument();
    let resolveStale!: (documents: ProjectDocument[]) => void;
    const listDocuments = vi.fn((projectId: string): Promise<ProjectDocument[]> =>
      projectId === 'p1'
        ? new Promise((resolve) => {
            resolveStale = resolve;
          })
        : Promise.resolve([]),
    );
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([
        makeProject(),
        makeProject({ id: 'p2', slug: 'beta', name: 'Beta' }),
      ]),
      listDocuments,
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await screen.findByRole('heading', { name: ru['knowledge.title'] });
    // Wait for the initial p1 request so its deferred promise exists.
    await waitFor(() => expect(listDocuments).toHaveBeenCalledWith('p1', expect.anything()));

    await user.selectOptions(screen.getByLabelText(ru['common.project']), 'p2');
    await waitFor(() =>
      expect(listDocuments).toHaveBeenLastCalledWith('p2', expect.anything()),
    );

    // The late p1 response must not overwrite the fresh p2 state.
    resolveStale([staleDocument]);
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Gateway decision')).not.toBeInTheDocument();
  });

  it('ignores a stale document response after a quick switch', async () => {
    const first = knowledgeDocument();
    const second = knowledgeDocument({
      id: 'doc2',
      key: 'docs/other.md',
      title: 'Другой документ',
    });
    let resolveFirst!: (document: ProjectDocument) => void;
    const getDocument = vi.fn((documentId: string): Promise<ProjectDocument> =>
      documentId === 'doc1'
        ? new Promise((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve(second),
    );
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([first, second]),
      getDocument,
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));
    await user.click(await screen.findByText('Другой документ'));
    expect(
      await screen.findByRole('heading', { name: 'Другой документ' }),
    ).toBeInTheDocument();

    resolveFirst(first);
    await waitFor(() => expect(getDocument).toHaveBeenCalledTimes(2));
    expect(
      screen.getByRole('heading', { name: 'Другой документ' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'Gateway decision' }),
    ).not.toBeInTheDocument();
  });
});


describe('knowledge permissions and list details (KNOW-02.1)', () => {
  function revision(number: number) {
    return {
      id: `dr${number}`,
      document_id: 'doc1',
      revision_number: number,
      sha256: 'a'.repeat(64),
      source: 'upload',
      created_by: '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      created_at: '2026-01-01T00:00:00+00:00',
    };
  }

  function readableViewFixture() {
    const document = knowledgeDocument({
      latest: { ...revision(2), sha256: 'b'.repeat(64) },
    });
    return { document, revisions: [revision(1), revision(2)] };
  }

  it('hides create, import, edit, link and restore controls from a viewer', async () => {
    const { document, revisions } = readableViewFixture();
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('viewer')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue(revisions),
    });
    renderKnowledge(client);
    await userEvent.setup().click(await screen.findByText('Gateway decision'));
    await screen.findByRole('heading', { name: 'Gateway decision' });
    expect(
      screen.queryByRole('button', { name: ru['knowledge.create.title'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.import'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.edit'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.approve'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.archive'] }),
    ).not.toBeInTheDocument();

    await userEvent.setup().click(
      screen.getByRole('tab', { name: ru['knowledge.tab.history'] }),
    );
    expect(
      await screen.findByText(ru['knowledge.history.current']),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.history.restore'] }),
    ).not.toBeInTheDocument();

    await userEvent.setup().click(
      screen.getByRole('tab', { name: ru['knowledge.tab.links'] }),
    );
    expect(
      screen.queryByRole('button', { name: ru['knowledge.addLinkButton'] }),
    ).not.toBeInTheDocument();
  });

  it('lets a member edit but not approve or archive', async () => {
    const document = knowledgeDocument();
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('member')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    await userEvent.setup().click(await screen.findByText('Gateway decision'));

    expect(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.approve'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['knowledge.archive'] }),
    ).not.toBeInTheDocument();
  });

  it('shows the last update date in the document list', async () => {
    const document = knowledgeDocument({
      updated_at: '2026-01-02T03:04:05+00:00',
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
    });
    renderKnowledge(client);

    const item = await screen.findByText('Gateway decision');
    expect(item.closest('.knowledge-item')?.textContent).toContain(
      ru['knowledge.updated'],
    );
    expect(item.closest('.knowledge-item')?.textContent).toContain('2026');
  });
});

// --- KNOW-02.1 leftovers: search/filters guard, request invalidation,
// browser history guard ---


describe('knowledge unsaved-work guard on search and filters (KNOW-02.1 leftovers)', () => {
  it('asks for confirmation when the search query changes while dirty', async () => {
    const document = knowledgeDocument();
    const listDocuments = vi.fn().mockResolvedValue([document]);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments,
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Правка при поиске');

    // A denied confirmation leaves the query untouched.
    const searchInput = screen.getByPlaceholderText('Markdown');
    await user.type(searchInput, 'ш');
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    expect((searchInput as HTMLInputElement).value).toBe('');
    expect(listDocuments).not.toHaveBeenCalledWith('p1', {
      query: 'ш',
      category: '',
      tags: [],
    });

    // An accepted confirmation applies the query (debounce 300ms).
    confirmSpy.mockReturnValue(true);
    await user.type(searchInput, 'ш');
    expect((searchInput as HTMLInputElement).value).toBe('ш');
    await new Promise((resolve) => setTimeout(resolve, 700));
    const lastCall = listDocuments.mock.calls[listDocuments.mock.calls.length - 1];
    expect(lastCall?.[0]).toBe('p1');
    expect(
      (lastCall?.[1] as { query?: string } | undefined)?.query,
    ).toBe('ш');
    confirmSpy.mockRestore();
  }, 15000);

  it('asks for confirmation when category filters change while dirty', async () => {
    const document = knowledgeDocument();
    const listDocuments = vi.fn().mockResolvedValue([document]);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments,
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Правка при фильтре');

    const filterSelect = (
      screen.getAllByLabelText(ru['knowledge.category.all']) as HTMLSelectElement[]
    )[0];
    await user.selectOptions(filterSelect, 'decision');
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    // The controlled filter keeps its previous value.
    expect(filterSelect.value).toBe('');
    expect(listDocuments).not.toHaveBeenCalledWith('p1', {
      query: '',
      category: 'decision',
      tags: [],
    });
    confirmSpy.mockRestore();
  });
});


describe('knowledge request invalidation (KNOW-02.1 leftovers)', () => {
  it('invalidates an in-flight card request when the selection is cleared', async () => {
    const document = knowledgeDocument();
    let resolveFirst!: (document: ProjectDocument) => void;
    const getDocument = vi.fn((documentId: string): Promise<ProjectDocument> =>
      documentId === 'doc1'
        ? new Promise((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve(document),
    );
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([
        makeProject(),
        makeProject({ id: 'p2', slug: 'beta', name: 'Beta' }),
      ]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument,
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    // Switching the project clears the selection and must invalidate the
    // in-flight card request.
    await user.selectOptions(screen.getByLabelText(ru['common.project']), 'p2');
    resolveFirst(document);
    await waitFor(() => expect(getDocument).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(ru['knowledge.selectDocument']),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'Gateway decision' }),
    ).not.toBeInTheDocument();
  });

  it('invalidates list requests immediately on search parameter changes', async () => {
    const document = knowledgeDocument();
    const other = knowledgeDocument({
      id: 'doc2',
      key: 'docs/other.md',
      title: 'Другой документ',
    });
    let resolveStale!: (documents: ProjectDocument[]) => void;
    const listDocuments = vi.fn(
      (
        projectId: string,
        params?: { query?: string; category?: string; tags?: string[] },
      ): Promise<ProjectDocument[]> => {
        if (projectId === 'p1' && params?.query === 'шлю') {
          return new Promise((resolve) => {
            resolveStale = resolve;
          });
        }
        return Promise.resolve([document]);
      },
    );
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments,
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await screen.findByRole('heading', { name: ru['knowledge.title'] });
    await screen.findByText('Gateway decision');

    // "шлю" triggers a deferred request; typing more invalidates it at once.
    await user.type(screen.getByPlaceholderText('Markdown'), 'шлю');
    await waitFor(() => {
      const last = listDocuments.mock.calls[listDocuments.mock.calls.length - 1];
      expect(last?.[0]).toBe('p1');
      expect((last?.[1] as { query?: string } | undefined)?.query).toBe('шлю');
    });
    await user.type(screen.getByPlaceholderText('Markdown'), 'з');

    resolveStale([other]);
    // The stale response ("шлю") must not land, the fresh one ("шлюз") must.
    await waitFor(() => {
      const last = listDocuments.mock.calls[listDocuments.mock.calls.length - 1];
      expect(last?.[0]).toBe('p1');
      expect((last?.[1] as { query?: string } | undefined)?.query).toBe('шлюз');
    });
    expect(screen.queryByText('Другой документ')).not.toBeInTheDocument();
    expect(await screen.findByText('Gateway decision')).toBeInTheDocument();
  }, 15000);
});


describe('knowledge history guard (KNOW-02.1 leftovers)', () => {
  it('pushes a sentinel and asks for confirmation on browser back while dirty', async () => {
    const document = knowledgeDocument();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));

    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Правка до кнопки назад');

    // The sentinel entry is on top of the history while dirty.
    expect(
      (window.history.state as { apptrekKnowledgeGuard?: boolean })
        ?.apptrekKnowledgeGuard,
    ).toBe(true);

    // jsdom does not dispatch popstate automatically; simulate the browser.
    window.history.back();
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    // A denied confirmation restores the sentinel.
    expect(
      (window.history.state as { apptrekKnowledgeGuard?: boolean })
        ?.apptrekKnowledgeGuard,
    ).toBe(true);

    // An accepted confirmation releases the guard: further popstate events
    // no longer trigger confirmations.
    confirmSpy.mockReturnValue(true);
    window.dispatchEvent(new PopStateEvent('popstate'));
    confirmSpy.mockClear();
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  }, 15000);
});


// --- KNOW-02.2 F-1: guard for the programmatic project switch via the
// picker (it navigates with a button click, not an <a> link) ---


describe('knowledge before-navigate guard (KNOW-02.2)', () => {
  function dispatchBeforeNavigate(): boolean {
    return window.dispatchEvent(
      new CustomEvent('apptrek:before-navigate', {
        detail: { to: '/projects/p2/knowledge' },
        cancelable: true,
      }),
    );
  }

  it('cancels apptrek:before-navigate while the editor has unsaved text', async () => {
    const document = knowledgeDocument();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([document]),
      getDocument: vi.fn().mockResolvedValue(document),
      listDocumentRevisions: vi.fn().mockResolvedValue([]),
    });
    renderKnowledge(client);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Gateway decision'));
    await user.click(
      await screen.findByRole('button', { name: ru['knowledge.edit'] }),
    );
    const summaryField = (
      screen.getAllByLabelText(ru['knowledge.create.summary']) as HTMLTextAreaElement[]
    )[0];
    await user.type(summaryField, 'Черновик перед сменой проекта');

    // A denied confirmation cancels the picker's navigation.
    let proceed = false;
    act(() => {
      proceed = dispatchBeforeNavigate();
    });
    expect(confirmSpy).toHaveBeenCalledWith(ru['knowledge.editor.unsaved']);
    expect(proceed).toBe(false);

    // An accepted confirmation lets the switch through.
    confirmSpy.mockReturnValue(true);
    act(() => {
      proceed = dispatchBeforeNavigate();
    });
    expect(proceed).toBe(true);
    expect(confirmSpy).toHaveBeenCalledTimes(2);

    // The dirty flags are cleared: the subscription lives only while dirty,
    // so a follow-up event no longer reaches the guard.
    confirmSpy.mockClear();
    act(() => {
      proceed = dispatchBeforeNavigate();
    });
    expect(proceed).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('does not interfere when there is no draft', async () => {
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue(sessionWithRole('owner')),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listDocuments: vi.fn().mockResolvedValue([knowledgeDocument()]),
    });
    renderKnowledge(client);
    await screen.findByRole('heading', { name: ru['knowledge.title'] });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const proceed = dispatchBeforeNavigate();
    expect(proceed).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
