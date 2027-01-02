import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeDocument, makeProject, testMe } from '../test-utils';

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

describe('вкладки «Знания»: Библиотека и Даша (KNOW-04 этап 3)', () => {
  it('по умолчанию открыта библиотека; вкладка «Даша» монтирует чат и предложения', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/knowledge', clientWithDocuments([]));
    const container = await screen.findByTestId('project-knowledge-tab');

    // Библиотека видна, «Даша» ещё не смонтирована (чтение канала не начато).
    expect(within(container).getByTestId('knowledge-view-library')).toBeVisible();
    expect(within(container).queryByTestId('knowledge-view-dasha')).not.toBeInTheDocument();

    await user.click(within(container).getByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));

    const dasha = within(container).getByTestId('knowledge-view-dasha');
    expect(await within(dasha).findByTestId('secretary-chat')).toBeInTheDocument();
    // Скрытое представление остаётся смонтированным и прячется CSS-классом.
    expect(within(container).getByTestId('knowledge-view-library'))
      .toHaveClass('knowledge-view--hidden');
    expect(within(dasha).queryByTestId('knowledge-view--hidden')).not.toBeInTheDocument();
  });

  it('переключение вкладок не теряет несохранённый текст библиотеки', async () => {
    const user = userEvent.setup();
    renderAt(
      '/projects/p1/knowledge',
      clientWithDocuments([makeDocument({ title: 'Паспорт проекта' })]),
    );
    const container = await screen.findByTestId('project-knowledge-tab');
    await within(container).findByText('Паспорт проекта');

    // Открываем карточку, редактор и оставляем несохранённую правку заголовка.
    await user.click(within(container).getByRole('button', { name: /Паспорт проекта/ }));
    await user.click(await within(container).findByRole('button', { name: ru['knowledge.edit'] }));
    const titleInput = await within(container).findByLabelText(ru['knowledge.editor.title']);
    await user.type(titleInput, ' (черновик)');

    await user.click(within(container).getByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));
    await user.click(within(container).getByRole('tab', { name: ru['knowledgeTab.view.library'] }));

    // Библиотека оставалась смонтированной: правка на месте, confirm не нужен.
    const sameInput = within(container).getByLabelText(ru['knowledge.editor.title']);
    expect(sameInput).toHaveValue('Паспорт проекта (черновик)');
  });

  it('deep link ?document=<id> из предложения Даши открывает документ библиотеки', async () => {
    renderAt(
      '/projects/p1/knowledge?document=doc1',
      clientWithDocuments([makeDocument({ title: 'Паспорт проекта' })]),
    );
    const container = await screen.findByTestId('project-knowledge-tab');
    // Карточка документа открыта без ручного выбора в списке.
    expect(
      await within(container).findByRole('heading', { name: 'Паспорт проекта' }),
    ).toBeInTheDocument();
  });
});

describe('вкладка «Даша» только владельцу (KNOW-04.2 §5)', () => {
  it.each(['member', 'lead'])(
    'не-владелец (%s) видит только «Библиотеку»: вкладки «Даша» нет и канал не запрашивается',
    async (role) => {
      const secretaryRead = vi.fn();
      renderAt(
        '/projects/p1/knowledge',
        makeApi({
          getMe: vi.fn().mockResolvedValue({
            ...testMe,
            memberships: [{ scope_kind: 'project', scope_id: 'p1', role }],
          }),
          listProjects: vi.fn().mockResolvedValue([project]),
          getProject: vi.fn().mockResolvedValue(project),
          listDocuments: vi.fn().mockResolvedValue([]),
          getDocument: vi.fn().mockResolvedValue(null),
          secretaryChat: {
            key: () => 'key-1',
            read: secretaryRead,
            send: vi.fn(),
            stop: vi.fn(),
          },
        }),
      );
      const container = await screen.findByTestId('project-knowledge-tab');

      // Библиотека работает, вкладки «Даша» и её представление отсутствуют.
      expect(
        within(container).getByRole('tab', { name: ru['knowledgeTab.view.library'] }),
      ).toBeInTheDocument();
      expect(
        within(container).queryByRole('tab', { name: ru['knowledgeTab.view.dasha'] }),
      ).not.toBeInTheDocument();
      expect(
        within(container).queryByTestId('knowledge-view-dasha'),
      ).not.toBeInTheDocument();
      await within(container).findByText(ru['knowledge.empty']);

      // Представление Даши не смонтировано — чтение канала не начиналось.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(secretaryRead).not.toHaveBeenCalled();
    },
  );
});
