import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeDocument, makeProject } from '../test-utils';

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

const project = makeProject({ id: 'p1', name: 'Альфа' });

function clientWithDocuments(documents: ReturnType<typeof makeDocument>[]) {
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([project]),
    getProject: vi.fn().mockResolvedValue(project),
    listTasks: vi.fn().mockResolvedValue([]),
    listDocuments: vi.fn().mockResolvedValue(documents),
    getDocument: vi.fn().mockResolvedValue(documents[0] ?? null),
    listDocumentRevisions: vi.fn().mockResolvedValue([]),
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('project knowledge tab container (KNOW-02.2)', () => {
  it('mounts the knowledge library with the routed project id and the PRJ contract', async () => {
    renderAt(
      '/projects/p1/knowledge',
      clientWithDocuments([
        makeDocument({
          title: 'Паспорт проекта',
          summary: 'Основные сведения',
          tags: ['net'],
          row_version: 2,
        }),
      ]),
    );

    // Контракт PRJ-01.6 сохранён: testid, project id, заголовок и подсказка.
    const container = await screen.findByTestId('project-knowledge-tab');
    expect(container).toHaveAttribute('data-project-id', 'p1');
    expect(
      within(container).getByRole('heading', { name: ru['knowledgeTab.title'] }),
    ).toBeInTheDocument();
    expect(
      within(container).getByRole('link', { name: ru['knowledgeTab.documentsLink'] }),
    ).toHaveAttribute('href', '/projects/p1/documents');

    // Библиотека работает внутри контейнера: список из API, без своего
    // выбора проекта (проект задан маршрутом).
    expect(
      within(container).getByLabelText(ru['knowledge.search']),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(ru['common.project'])).not.toBeInTheDocument();
    expect(
      await within(container).findByText('Паспорт проекта'),
    ).toBeInTheDocument();
  });

  it('shows the honest empty state when the project has no documents', async () => {
    renderAt('/projects/p1/knowledge', clientWithDocuments([]));

    const container = await screen.findByTestId('project-knowledge-tab');
    expect(container).toHaveAttribute('data-project-id', 'p1');
    expect(
      await within(container).findByText(ru['knowledge.empty']),
    ).toBeInTheDocument();
    expect(within(container).queryByText('Паспорт проекта')).not.toBeInTheDocument();
  });
});
