import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useEffect } from 'react';
import { App } from './App';
import { I18nProvider } from './i18n';
import { ThemeProvider } from './theme/ThemeProvider';
import { ru } from './i18n/ru';
import {
  makeApi,
  makeProject,
  makeTask,
  testMe,
  testParticipant,
} from './test-utils';
import type { MeResponse, Participant } from './api/types';

/** Текущий адрес приложения для проверок URL в тестах. */
export interface UrlRef {
  current: string;
}

function LocationProbe({ urlRef }: { urlRef: UrlRef }) {
  const location = useLocation();
  useEffect(() => {
    urlRef.current = location.pathname + location.search;
  }, [location, urlRef]);
  return null;
}

function renderAt(path: string, client: ReturnType<typeof makeApi>, urlRef?: UrlRef) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          {urlRef ? <LocationProbe urlRef={urlRef} /> : null}
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function boardClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    getProject: vi.fn().mockResolvedValue(makeProject()),
    listTasks: vi.fn().mockResolvedValue([
      makeTask({ id: 't1', number: 1, title: 'Task one', state: 'planned' }),
    ]),
    listProjectMembers: vi.fn().mockResolvedValue([]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    listTaskProposals: vi.fn().mockResolvedValue([]),
    getTask: vi.fn().mockResolvedValue(makeTask({ id: 't1' })),
    listTaskEvents: vi.fn().mockResolvedValue([]),
    listSpecRevisions: vi.fn().mockResolvedValue([]),
    listTaskSubmissions: vi.fn().mockResolvedValue([]),
    ...overrides,
  });
}

describe('CR-01: the Dasha chat survives a task card opened by a real click', () => {
  it('hides an unpinned chat when a task card opens and restores it on close', async () => {
    const user = userEvent.setup();
    const client = boardClient();
    renderAt('/projects/p1/board', client);

    // Открываем чат и пишем черновик.
    await user.click(
      await screen.findByRole('button', { name: ru['shell.openDasha'] }),
    );
    const draft = await screen.findByLabelText(ru['shell.chatPlaceholder']);
    await user.type(draft, 'черновик до карточки');

    // Клик по карточке задачи с доски: обычный переход по маршруту.
    await user.click(
      await screen.findByRole('button', { name: '#1 Task one' }),
    );

    // Карточка открылась в панели; чат скрыт, но жив (не закрыт).
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');
    expect(drawer).toHaveAttribute('data-entity-id', 't1');
    expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument();

    // Доска проекта задачи остаётся основным экраном (CR-02).
    await waitFor(
      () => expect(screen.getAllByTestId('board').length).toBeGreaterThan(0),
      { timeout: 5000 },
    );

    // Закрытие карточки возвращает чат с черновиком.
    await user.click(
      within(drawer).getByRole('button', { name: ru['common.close'] }),
    );
    expect(
      await screen.findByTestId('chat-drawer'),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(ru['shell.chatPlaceholder']),
    ).toHaveValue('черновик до карточки');
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
  }, 30000);

  it('does not resurrect a chat that was never opened', async () => {
    const user = userEvent.setup();
    const client = boardClient();
    renderAt('/projects/p1/board', client);

    await user.click(
      await screen.findByRole('button', { name: '#1 Task one' }),
    );
    const drawer = await screen.findByTestId('entity-drawer');
    await user.click(
      within(drawer).getByRole('button', { name: ru['common.close'] }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument();
  });
});

describe('CR-02: the card opens over the original screen', () => {
  it('keeps My Work mounted under the task card and returns to it on close', async () => {
    const user = userEvent.setup();
    const client = boardClient({
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listTasks: vi.fn().mockImplementation((projectId: string) =>
        projectId === 'p1'
          ? Promise.resolve([
              makeTask({
                id: 't1',
                number: 1,
                title: 'Assigned work',
                state: 'in_progress',
                assignee_participant_id: testParticipant.id,
              }),
            ])
          : Promise.resolve([]),
      ),
    });
    renderAt('/my-work', client);

    // Исходный экран «Мои дела».
    const list = await screen.findByTestId('my-work-list');
    await within(list).findByRole('link', { name: '#1 Assigned work' });
    expect(screen.queryByTestId('board')).not.toBeInTheDocument();

    // Открываем карточку задачи.
    await user.click(
      within(list).getByRole('link', { name: '#1 Assigned work' }),
    );

    // Карточка в панели; «Мои дела» остаются смонтированными, доска не
    // пересоздаётся (CR-02/CTX-02).
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');
    expect(screen.getByTestId('my-work-list')).toBeInTheDocument();
    expect(screen.queryByTestId('board')).not.toBeInTheDocument();

    // Закрытие возвращает на исходный экран.
    await user.click(
      within(drawer).getByRole('button', { name: ru['common.close'] }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('my-work-list')).toBeInTheDocument();
  });

  it('lands a deep task link on the project board with the panel open', async () => {
    const client = boardClient();
    renderAt('/tasks/t1', client);

    // Панель открылась по прямому URL.
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');

    // Осмысленный fallback: доска проекта задачи внутри «Плана работ»;
    // адрес заменён разделом, активны вкладка «План работ» и подвкладка «Задачи».
    await waitFor(() => {
      const current = Array.from(
        document.querySelectorAll('a[aria-current="page"]'),
      ).map((link) => link.getAttribute('href'));
      expect(current).toContain('/projects/p1/plan');
      expect(current).toContain('/projects/p1/board');
      expect(screen.getAllByTestId('board').length).toBeGreaterThan(0);
    }, { timeout: 5000 });

    // Закрытие карточки остаётся на доске.
    await userEvent.setup().click(
      within(drawer).getByRole('button', { name: ru['common.close'] }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('board')).toBeInTheDocument();
  }, 30000);

  it('keeps the selected project context in the shell on global pages', async () => {
    const user = userEvent.setup();
    const client = boardClient();
    renderAt('/projects/p1/board', client);

    // Выбор проекта сохраняется оболочкой.
    await screen.findByTestId('board');
    expect(localStorage.getItem('apptrek.selectedProject')).toBe('p1');

    // На глобальной странице проектный контекст оболочки не теряется.
    await user.click(screen.getByRole('link', { name: ru['nav.myWork'] }));
    await screen.findByTestId('my-work-list');
    expect(
      await screen.findByRole('link', { name: /Alpha/ }),
    ).toBeInTheDocument();
  });

  it('drops a restored project the user can no longer access', async () => {
    localStorage.setItem('apptrek.selectedProject', 'p-gone');
    renderAt('/projects', makeApi({ listProjects: vi.fn().mockResolvedValue([makeProject()]) }));

    await screen.findByRole('heading', { name: ru['projects.title'] });
    await waitFor(() =>
      // Проект недоступен: восстановленный выбор сброшен, пикер не показан.
      expect(localStorage.getItem('apptrek.selectedProject')).toBeNull(),
    );
    expect(
      screen.queryByRole('button', { name: /Переключить проект/ }),
    ).not.toBeInTheDocument();
  });
});

// Регрессия ТЗ-03.1.1 (живая проверка): закрытие карточки на адресуемом
// маршруте возвращало панель, но не URL, из-за чего повторный клик по той же
// задаче не открывал карточку (pathname не менялся).
describe('CR-02: closing an entity returns the URL to the original screen', () => {
  function myWorkClient(): ReturnType<typeof makeApi> {
    return boardClient({
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
      listTasks: vi.fn().mockImplementation((projectId: string) =>
        projectId === 'p1'
          ? Promise.resolve([
              makeTask({
                id: 't1',
                number: 1,
                title: 'Assigned work',
                state: 'in_progress',
                assignee_participant_id: testParticipant.id,
              }),
              makeTask({
                id: 't2',
                number: 2,
                title: 'Second task',
                state: 'planned',
              }),
            ])
          : Promise.resolve([]),
      ),
    });
  }

  it('restores the original URL with search on close and reopens the same task on a second click', async () => {
    const user = userEvent.setup();
    const urlRef: UrlRef = { current: '' };
    renderAt('/my-work?tab=mine', myWorkClient(), urlRef);

    const list = await screen.findByTestId('my-work-list');
    await within(list).findByRole('link', { name: '#1 Assigned work' });
    expect(urlRef.current).toBe('/my-work?tab=mine');

    // Клик по задаче: URL становится адресуемым маршрутом сущности.
    await user.click(
      within(list).getByRole('link', { name: '#1 Assigned work' }),
    );
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');
    expect(drawer).toHaveAttribute('data-entity-id', 't1');
    await waitFor(() => expect(urlRef.current).toBe('/tasks/t1'));
    // «Мои дела» остаются под карточкой вместе с query-string (CR-02).
    expect(screen.getByTestId('my-work-list')).toBeInTheDocument();

    // Закрытие возвращает исходный адрес вместе с search.
    await user.click(
      within(drawer).getByRole('button', { name: ru['common.close'] }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(urlRef.current).toBe('/my-work?tab=mine'));
    expect(screen.getByTestId('my-work-list')).toBeInTheDocument();

    // Повторный клик по той же задаче снова открывает панель.
    const listAfter = screen.getByTestId('my-work-list');
    await user.click(
      within(listAfter).getByRole('link', { name: '#1 Assigned work' }),
    );
    const reopened = await screen.findByTestId('entity-drawer');
    expect(reopened).toHaveAttribute('data-entity-id', 't1');
    await waitFor(() => expect(urlRef.current).toBe('/tasks/t1'));
  }, 30000);

  it('returns the URL on Escape and opens a different entity afterwards', async () => {
    const user = userEvent.setup();
    const urlRef: UrlRef = { current: '' };
    renderAt('/my-work', myWorkClient(), urlRef);

    const list = await screen.findByTestId('my-work-list');
    await within(list).findByRole('link', { name: '#2 Second task' });

    await user.click(
      within(list).getByRole('link', { name: '#2 Second task' }),
    );
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-id', 't2');
    await waitFor(() => expect(urlRef.current).toBe('/tasks/t2'));

    // Escape закрывает карточку и возвращает исходный экран в адресе.
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(urlRef.current).toBe('/my-work'));

    // После закрытия другая сущность открывается без ограничений.
    const listAfter = screen.getByTestId('my-work-list');
    await user.click(
      within(listAfter).getByRole('link', { name: '#1 Assigned work' }),
    );
    const reopened = await screen.findByTestId('entity-drawer');
    expect(reopened).toHaveAttribute('data-entity-id', 't1');
    await waitFor(() => expect(urlRef.current).toBe('/tasks/t1'));
  }, 30000);
});

describe('CR-06: the Dasha draft is bound to the account', () => {
  const draftKeyFor = (id: string) => `apptrek.dashaDraft.${id}`;

  it('clears the draft on logout and does not leak it to the next user', async () => {
    const user = userEvent.setup();
    const clientB = makeApi({
      getMe: vi.fn().mockResolvedValue(testMe),
      listProjects: vi.fn().mockResolvedValue([makeProject()]),
    });
    renderAt('/projects', clientB);

    // Пользователь A пишет черновик Даши.
    await user.click(
      await screen.findByRole('button', { name: ru['shell.openDasha'] }),
    );
    await user.type(
      await screen.findByLabelText(ru['shell.chatPlaceholder']),
      'секретный черновик',
    );
    expect(
      Object.keys(sessionStorage).some((key) =>
        key.startsWith('apptrek.dashaDraft.'),
      ),
    ).toBe(true);

    // Выход в той же вкладке.
    await user.click(
      await screen.findByRole('button', { name: ru['shell.profileMenu'] }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: ru['auth.logout'] }),
    );
    expect(
      await screen.findByRole('heading', { name: ru['auth.login.title'] }),
    ).toBeInTheDocument();

    // Черновик A удалён при logout.
    expect(
      Object.keys(sessionStorage).filter((key) =>
        key.startsWith('apptrek.dashaDraft.'),
      ),
    ).toEqual([]);

    // Пользователь B входит в той же вкладке и не видит черновик A.
    const participantB: Participant = {
      id: '22222222-2222-2222-2222-222222222222',
      handle: 'other',
      kind: 'human',
      display_name: 'Other',
      archived: false,
    };
    const clientAfterLogin = makeApi({
      login: vi.fn().mockResolvedValue({
        totp_required: false,
        csrf_token: 'csrf-b',
        participant: participantB,
      }),
      getMe: vi.fn().mockResolvedValue({
        ...testMe,
        participant: participantB,
      } as MeResponse),
      listProjects: vi.fn().mockResolvedValue([]),
    });
    // Один клиент на всю сессию страницы: подменяем методы под сценарий B.
    (clientB as unknown as Record<string, unknown>).login =
      clientAfterLogin.login;
    (clientB as unknown as Record<string, unknown>).getMe =
      clientAfterLogin.getMe;
    (clientB as unknown as Record<string, unknown>).listProjects =
      clientAfterLogin.listProjects;

    await user.type(screen.getByLabelText(ru['auth.email']), 'b@example.test');
    await user.type(
      screen.getByLabelText(ru['auth.password']),
      'password-b',
    );
    await user.click(screen.getByRole('button', { name: ru['auth.signIn'] }));

    await screen.findByRole('heading', { name: ru['projects.title'] });
    await user.click(
      await screen.findByRole('button', { name: ru['shell.openDasha'] }),
    );
    // B видит пустой черновик: ключ привязан к учётной записи.
    expect(
      screen.getByLabelText(ru['shell.chatPlaceholder']),
    ).toHaveValue('');
    expect(sessionStorage.getItem(draftKeyFor(participantB.id))).toBeNull();
  }, 30000);
});
