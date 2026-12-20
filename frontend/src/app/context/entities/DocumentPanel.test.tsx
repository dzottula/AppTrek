import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../../api/client';
import { App } from '../../../App';
import { I18nProvider } from '../../../i18n';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { ru } from '../../../i18n/ru';
import {
  makeApi,
  makeDocument,
  makeProject,
  testParticipant,
} from '../../../test-utils';
import type { DocumentRevisionSummary, ProjectDocument } from '../../../api/types';

const project = makeProject();

function makeDoc(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return makeDocument({ project_id: project.id, ...overrides });
}

function makeRevision(
  overrides: Partial<DocumentRevisionSummary> = {},
): DocumentRevisionSummary {
  return {
    id: 'dr2',
    document_id: 'doc1',
    revision_number: 2,
    sha256: 'b'.repeat(64),
    source: 'upload',
    created_by: testParticipant.id,
    created_at: '2026-01-02T00:00:00+00:00',
    ...overrides,
  };
}

function panelClient(
  options: Partial<Parameters<typeof makeApi>[0]> & {
    document?: ProjectDocument;
    revisions?: DocumentRevisionSummary[];
  } = {},
): ReturnType<typeof makeApi> {
  const {
    document = makeDoc(),
    revisions = [],
    ...overrides
  } = options;
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([project]),
    listDocuments: vi.fn().mockResolvedValue([document]),
    getDocument: vi.fn().mockResolvedValue(document),
    listDocumentRevisions: vi.fn().mockResolvedValue(revisions),
    ...overrides,
  });
}

function renderAt(path: string, client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('document entity route and panel', () => {
  it('opens the document panel over the section page by URL', async () => {
    const client = panelClient();

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'document');
    expect(drawer).toHaveAttribute('data-entity-id', 'doc1');
    expect(client.getDocument).toHaveBeenCalledWith('doc1');
    await waitFor(() =>
      expect(screen.getByTestId('documents-page')).toBeInTheDocument(),
    );
  });

  it('closes back to the project documents section', async () => {
    const user = userEvent.setup();
    const client = panelClient();

    renderAt('/documents/doc1', client);

    await screen.findByTestId('entity-drawer');
    await user.click(screen.getByRole('button', { name: ru['common.close'] }));

    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(client.listDocuments).toHaveBeenCalledWith(project.id);
    expect(
      screen.getByRole('heading', { name: ru['documents.title'], level: 1 }),
    ).toBeInTheDocument();
  });

  it('shows an honest error for a missing or forbidden document', async () => {
    const client = panelClient({
      getDocument: vi
        .fn()
        .mockRejectedValue(new ApiError(404, 'not_found', 'missing')),
    });

    renderAt('/documents/doc1', client);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.not_found'],
    );
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
  });

  it('renders markdown safely: html tags stay text, not DOM', async () => {
    const client = panelClient({
      document: makeDoc({
        key: 'docs/readme.md',
        content:
          '# Title\n\n**Bold** and `code` with <img src=x onerror="alert(1)"> and <b>html</b>\n\n- item one\n- item two\n',
      }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(
      await within(drawer).findByRole('heading', { name: 'Title', level: 3 }),
    ).toBeInTheDocument();
    expect(within(drawer).getByText(/Bold/)).toBeInTheDocument();
    expect(within(drawer).getByText(/item one/)).toBeInTheDocument();

    // HTML из содержимого не превращается в DOM-разметку.
    expect(within(drawer).queryByRole('img')).not.toBeInTheDocument();
    expect(drawer.querySelector('.doc-preview b')).toBeNull();
    expect(
      within(drawer).getByText(/<img src=x onerror="alert\(1\)">/),
    ).toBeInTheDocument();
  });

  it('toggles markdown preview to the escaped source view', async () => {
    const user = userEvent.setup();
    const client = panelClient({
      document: makeDoc({
        key: 'docs/readme.md',
        content: '# Title\n\nBody text with <b>html</b>\n',
      }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    await within(drawer).findByRole('heading', { name: 'Title', level: 3 });

    await user.click(
      within(drawer).getByRole('tab', { name: ru['documents.sourceView'] }),
    );
    const pre = drawer.querySelector('pre');
    expect(pre?.textContent).toContain('# Title\n\nBody text with <b>html</b>');
    // Исходник показан как текст, разметки внутри нет.
    expect(pre?.querySelectorAll('b, script').length).toBe(0);
  });

  it('shows html only as isolated source text with the honest notice', async () => {
    const client = panelClient({
      document: makeDoc({
        key: 'pages/page.html',
        content: '<b>should not be markup</b><script>alert(1)</script>',
      }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(
      await within(drawer).findByText(ru['documents.htmlIsolated']),
    ).toBeInTheDocument();
    const pre = drawer.querySelector('pre');
    expect(pre?.textContent).toContain('<b>should not be markup</b>');
    // Никакой html-разметки в DOM: содержимое pre — чистый текст.
    expect(pre?.children.length).toBe(0);
    expect(drawer.querySelector('script')).toBeNull();
    expect(
      within(drawer).queryByRole('tab', { name: ru['documents.preview'] }),
    ).not.toBeInTheDocument();
  });

  it('renders code formats as a monospace pre without preview modes', async () => {
    const client = panelClient({
      document: makeDoc({
        key: 'config/settings.json',
        content: '{"enabled": true}',
      }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    const pre = await within(drawer).findByText(
      (_, element) => element?.tagName === 'PRE',
    );
    expect(pre).toHaveTextContent('{"enabled": true}');
    expect(
      within(drawer).queryByRole('tab', { name: ru['documents.preview'] }),
    ).not.toBeInTheDocument();
  });

  it('explains unsupported formats honestly while keeping download', async () => {
    const client = panelClient({
      document: makeDoc({
        key: 'bin/data.bin',
        content: 'raw-bytes-like',
      }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(
      await within(drawer).findByText(ru['documents.formatUnsupported']),
    ).toBeInTheDocument();
    expect(
      within(drawer).getByRole('button', { name: ru['documents.download'] }),
    ).toBeEnabled();
  });

  it('disables download without content and explains why', async () => {
    const client = panelClient({
      document: makeDoc({ content: null, latest: null }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(
      await within(drawer).findByText(ru['documents.noContent']),
    ).toBeInTheDocument();
    expect(
      within(drawer).getByRole('button', { name: ru['documents.download'] }),
    ).toBeDisabled();
    expect(
      within(drawer).getByText(ru['documents.downloadDisabled']),
    ).toBeInTheDocument();
  });

  it('downloads real content via Blob and an anchor with a filename from the key', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-url');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const appendChild = vi.spyOn(document.body, 'appendChild');

    const client = panelClient({
      document: makeDoc({ key: 'docs/readme.md', content: '# Readme body' }),
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    // Панель сначала показывает загрузку: кнопка появляется после того,
    // как документ и его содержимое догрузятся, поэтому ждём её.
    await user.click(
      await within(drawer).findByRole('button', {
        name: ru['documents.download'],
      }),
    );

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(clickSpy).toHaveBeenCalled();
    const anchor = appendChild.mock.calls
      .map((call) => call[0])
      .find((node) => node instanceof HTMLAnchorElement) as
      | HTMLAnchorElement
      | undefined;
    expect(anchor?.download).toBe('readme.md');
    expect(anchor?.href).toContain('blob:mock-url');
  });

  it('lists the real revision history with the honest old-revision note', async () => {
    const client = panelClient({
      revisions: [
        makeRevision({ revision_number: 2 }),
        makeRevision({
          id: 'dr1',
          revision_number: 1,
          source: 'git_import',
          sha256: 'c'.repeat(64),
        }),
      ],
    });

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(await within(drawer).findByText(/v2/)).toBeInTheDocument();
    expect(within(drawer).getByText(/bbbbbbbbbbbb/)).toBeInTheDocument();
    expect(within(drawer).getByText(/cccccccccccc/)).toBeInTheDocument();
    expect(
      within(drawer).getByText(/репозиторий/),
    ).toBeInTheDocument();
    expect(
      within(drawer).getByText(ru['documents.oldRevisionsNote']),
    ).toBeInTheDocument();
  });

  it('keeps comments and ADR-051 notes honest', async () => {
    const client = panelClient();

    renderAt('/documents/doc1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(
      await within(drawer).findByText(ru['documents.commentsNotConnected']),
    ).toBeInTheDocument();
    expect(within(drawer).getByText(ru['documents.adr051Note'])).toBeInTheDocument();
  });
});
