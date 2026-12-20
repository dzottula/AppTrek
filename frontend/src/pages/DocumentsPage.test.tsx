import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeDocument, makeProject, testParticipant } from '../test-utils';
import type { ProjectDocument } from '../api/types';

const project = makeProject();

function makeDoc(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return makeDocument({ project_id: project.id, ...overrides });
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

describe('documents page (DOC-01, list and filters)', () => {
  it('renders document rows with source and kind badges and version', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([
        makeDoc({ id: 'doc1', title: 'Readme', key: 'docs/readme.md' }),
        makeDoc({
          id: 'doc2',
          title: 'Repo spec',
          key: 'repo/spec.md',
          source_kind: 'git_import',
          latest: {
            id: 'dr2',
            document_id: 'doc2',
            revision_number: 4,
            sha256: 'b'.repeat(64),
            source: 'git_import',
            created_by: testParticipant.id,
            created_at: '2026-01-02T00:00:00+00:00',
          },
        }),
        makeDoc({
          id: 'doc3',
          title: 'TZ draft',
          key: 'drafts/tz.md',
          kind: 'draft_tz',
        }),
      ]),
    });

    renderAt(`/projects/${project.id}/documents`, client);

    expect(
      await screen.findByRole('heading', { name: ru['documents.title'], level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Readme')).toBeInTheDocument();
    expect(screen.getByText('docs/readme.md')).toBeInTheDocument();
    expect(screen.getAllByText(ru['documents.source.git']).length).toBe(1);
    expect(screen.getByText(ru['documents.kindDraftTz'])).toBeInTheDocument();
    expect(screen.getByText('v4')).toBeInTheDocument();
    // Честная пометка о нереализованных способах работы.
    expect(screen.getByText(ru['documents.notConnectedNote'])).toBeInTheDocument();
  });

  it('filters documents by source and kind and searches by title/key', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([
        makeDoc({ id: 'doc1', title: 'Readme', key: 'docs/readme.md' }),
        makeDoc({
          id: 'doc2',
          title: 'Repo spec',
          key: 'repo/spec.md',
          source_kind: 'git_import',
        }),
      ]),
    });

    renderAt(`/projects/${project.id}/documents`, client);

    await screen.findByText('Readme');

    await user.click(
      screen.getByRole('button', { name: ru['documents.filterGit'] }),
    );
    expect(screen.getByText('Repo spec')).toBeInTheDocument();
    expect(screen.queryByText('Readme')).not.toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: ru['documents.filterAll'] }),
    );
    await user.click(
      screen.getByRole('button', { name: ru['documents.filterDraft'] }),
    );
    expect(screen.getByText(ru['documents.emptyFiltered'])).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: ru['documents.filterAll'] }),
    );
    await user.type(
      screen.getByRole('searchbox', { name: ru['documents.search'] }),
      'readme',
    );
    expect(screen.getByText('Readme')).toBeInTheDocument();
    expect(screen.queryByText('Repo spec')).not.toBeInTheDocument();
  });

  it('creates a document through the dialog and reports create or update honestly', async () => {
    const user = userEvent.setup();
    const uploadDocument = vi
      .fn()
      .mockResolvedValue({ document: makeDoc(), changed: false });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([]),
      uploadDocument,
    });

    renderAt(`/projects/${project.id}/documents`, client);

    await user.click(
      await screen.findByRole('button', { name: ru['documents.create'] }),
    );
    await user.type(
      screen.getByLabelText(ru['documents.key']),
      'notes/decision.md',
    );
    await user.type(
      screen.getByLabelText(ru['documents.titleField']),
      'Decision',
    );
    await user.type(
      screen.getByLabelText(ru['documents.content']),
      '# Decision',
    );
    await user.click(
      screen.getByRole('button', { name: ru['documents.submit'] }),
    );

    await waitFor(() =>
      expect(uploadDocument).toHaveBeenCalledWith(project.id, {
        key: 'notes/decision.md',
        title: 'Decision',
        content: '# Decision',
      }),
    );
    expect(await screen.findByText(ru['documents.created'])).toBeInTheDocument();
  });

  it('reports import counts from the server result', async () => {
    const user = userEvent.setup();
    const importDocuments = vi.fn().mockResolvedValue({
      created: 2,
      updated: 1,
      unchanged: 3,
      documents: [],
    });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([]),
      importDocuments,
    });

    renderAt(`/projects/${project.id}/documents`, client);

    await user.click(
      await screen.findByRole('button', { name: ru['documents.importServer'] }),
    );

    expect(
      await screen.findByText(
        ru['documents.importResult']
          .replace('{created}', '2')
          .replace('{updated}', '1')
          .replace('{unchanged}', '3'),
      ),
    ).toBeInTheDocument();
    expect(importDocuments).toHaveBeenCalledWith(project.id, {});
  });

  it('uploads a dropped text file with key and title from the filename', async () => {
    const uploadDocument = vi
      .fn()
      .mockResolvedValue({ document: makeDoc(), changed: false });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([]),
      uploadDocument,
    });

    renderAt(`/projects/${project.id}/documents`, client);

    await screen.findByTestId('documents-dropzone');
    const file = new File(['# Hello'], 'notes.md', { type: 'text/markdown' });
    fireEvent.drop(screen.getByTestId('documents-dropzone'), {
      dataTransfer: { files: [file] },
    });

    await waitFor(() =>
      expect(uploadDocument).toHaveBeenCalledWith(project.id, {
        key: 'notes.md',
        title: 'notes',
        content: '# Hello',
      }),
    );
    expect(
      await screen.findByText(
        ru['documents.dropResults']
          .replace('{created}', '1')
          .replace('{updated}', '0')
          .replace('{failed}', '0'),
      ),
    ).toBeInTheDocument();
  });

  it('rejects binary files honestly without a fake upload', async () => {
    const uploadDocument = vi.fn();
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([]),
      uploadDocument,
    });

    renderAt(`/projects/${project.id}/documents`, client);

    await screen.findByTestId('documents-dropzone');
    const image = new File(['binary'], 'photo.png', { type: 'image/png' });
    fireEvent.drop(screen.getByTestId('documents-dropzone'), {
      dataTransfer: { files: [image] },
    });

    expect(
      await screen.findByText(ru['documents.binaryRejected']),
    ).toBeInTheDocument();
    expect(uploadDocument).not.toHaveBeenCalled();

    // Альтернатива drag-and-drop: выбор файлов с компьютера.
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const textFile = new File(['text'], 'a.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [textFile] } });
    await waitFor(() => expect(uploadDocument).toHaveBeenCalledTimes(1));
  });

  it('shows an honest empty state without documents', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listDocuments: vi.fn().mockResolvedValue([]),
    });

    renderAt(`/projects/${project.id}/documents`, client);

    expect(await screen.findByText(ru['documents.empty'])).toBeInTheDocument();
  });
});
