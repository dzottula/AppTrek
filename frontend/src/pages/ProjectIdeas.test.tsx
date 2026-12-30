import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError } from '../api/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeIdea, makeProject, makeTask } from '../test-utils';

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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const ownerProject = makeProject({ id: 'p1', name: 'Альфа', role: 'owner' });

function ideasClient(overrides: Partial<Parameters<typeof makeApi>[0]> = {}) {
  const ideas = [
    makeIdea({ id: 'i1', number: 1, title: 'Первая идея', status: 'new', category: 'Процесс' }),
    makeIdea({ id: 'i2', number: 2, title: 'Вторая идея', status: 'discussing', messages_count: 3 }),
    makeIdea({ id: 'i3', number: 3, title: 'Созревшая идея', status: 'matured' }),
    makeIdea({ id: 'i4', number: 4, title: 'Отложенная идея', status: 'deferred', decision_note: 'Позже' }),
    makeIdea({ id: 'i5', number: 5, title: 'Отклонённая идея', status: 'rejected', decision_note: 'Не нужно' }),
  ];
  return makeApi({
    getProject: vi.fn().mockResolvedValue(ownerProject),
    listIdeas: vi.fn().mockResolvedValue({ ideas, total: ideas.length }),
    listProjects: vi.fn().mockResolvedValue([ownerProject]),
    ...overrides,
  });
}

describe('project ideas tab (PRJ-01.6)', () => {
  it('lists real ideas with metrics, views and search', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/ideas', ideasClient());

    const list = await screen.findByTestId('idea-list');
    expect(within(list).getByText('Первая идея')).toBeInTheDocument();
    expect(within(list).getByText('IDEA-001 · Процесс')).toBeInTheDocument();

    const metrics = screen.getByTestId('idea-metrics');
    expect(within(metrics).getByText(ru['ideas.total']).parentElement)
      .toHaveTextContent('5');
    expect(within(metrics).getByText(ru['ideas.countDeferred']).parentElement)
      .toHaveTextContent('1');

    // Представление «Архив» показывает отложенные и отклонённые идеи.
    await user.click(screen.getByRole('tab', { name: ru['ideas.view.archive'] }));
    expect(await within(list).findByText('Отложенная идея')).toBeInTheDocument();
    expect(within(list).getByText('Отклонённая идея')).toBeInTheDocument();
    expect(within(list).queryByText('Первая идея')).toBeNull();

    // Поиск фильтрует текущее представление.
    await user.click(screen.getByRole('tab', { name: ru['ideas.view.all'] }));
    await user.type(screen.getByLabelText(ru['ideas.search']), 'Созревшая');
    expect(within(list).getByText('Созревшая идея')).toBeInTheDocument();
    expect(within(list).queryByText('Первая идея')).toBeNull();
  });

  it('creates an idea through the dialog without turning it into a task', async () => {
    const user = userEvent.setup();
    const client = ideasClient({
      listIdeas: vi.fn().mockResolvedValue({ ideas: [], total: 0 }),
      createIdea: vi.fn().mockResolvedValue({
        idea: makeIdea({ id: 'i9', number: 1, title: 'Новая идея' }),
      }),
    });
    renderAt('/projects/p1/ideas', client);

    expect(await screen.findByText(ru['ideas.empty'])).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ru['ideas.new'] }));
    await user.type(screen.getByLabelText(ru['ideas.fieldTitle']), 'Новая идея');
    await user.type(screen.getByLabelText(ru['ideas.fieldCategory']), 'Архитектура');
    await user.click(screen.getByRole('button', { name: ru['ideas.create'] }));

    expect(client.createIdea).toHaveBeenCalledWith(
      'p1',
      { title: 'Новая идея', description: null, category: 'Архитектура' },
      expect.any(String),
    );
    expect(client.createTask).not.toHaveBeenCalled();
    await waitFor(() => expect(client.listIdeas).toHaveBeenCalledTimes(2));
  });

  it('opens the idea card, shows history and adds a discussion message', async () => {
    const user = userEvent.setup();
    const idea = makeIdea({
      id: 'i2', number: 2, title: 'Вторая идея', status: 'discussing',
      description: 'Подробное описание идеи', messages_count: 1,
    });
    const client = ideasClient({
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi.fn().mockResolvedValue({
        idea,
        messages: [{
          id: 'm1', idea_id: 'i2', author_id: 'u1', author_name: 'Эмма',
          body: 'Поддерживаю', created_at: '2026-01-02T00:00:00+00:00',
        }],
      }),
    });
    renderAt('/projects/p1/ideas', client);

    await user.click(await screen.findByTestId('idea-row-2'));
    const card = await screen.findByTestId('idea-card');
    expect(await within(card).findByText('Подробное описание идеи')).toBeInTheDocument();
    expect(within(card).getByText('Эмма')).toBeInTheDocument();
    expect(within(card).getByTestId('idea-messages')).toHaveTextContent('Поддерживаю');

    await user.type(within(card).getByLabelText(ru['ideas.comment']), 'Есть уточнение');
    await user.click(within(card).getByRole('button', { name: ru['ideas.send'] }));
    expect(client.addIdeaMessage).toHaveBeenCalledWith('i2', { body: 'Есть уточнение' });
  });

  it('records the owner decision and links an accepted idea to a task', async () => {
    const user = userEvent.setup();
    const idea = makeIdea({ id: 'i3', number: 3, title: 'Созревшая идея', status: 'matured', version: 4 });
    const task = makeTask({ id: 't7', number: 7, title: 'Задача по идее' });
    const client = ideasClient({
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      listTasks: vi.fn().mockResolvedValue([task]),
      getIdea: vi.fn().mockResolvedValue({ idea, messages: [] }),
      decideIdea: vi.fn().mockResolvedValue({
        idea: { ...idea, status: 'accepted', linked_task_id: 't7', version: 5 },
      }),
    });
    renderAt('/projects/p1/ideas', client);

    await user.click(await screen.findByTestId('idea-row-3'));
    const card = await screen.findByTestId('idea-card');
    await user.selectOptions(within(card).getByLabelText(ru['ideas.decisionStatus']), 'accepted');
    await user.selectOptions(within(card).getByLabelText(ru['ideas.linkedTaskField']), 't7');
    await user.click(within(card).getByRole('button', { name: ru['ideas.recordDecision'] }));

    expect(client.decideIdea).toHaveBeenCalledWith('i3', {
      expected_version: 4,
      status: 'accepted',
      note: null,
      linked_task_id: 't7',
    });
  });

  it('hides the decision form from a regular member and creation from a viewer', async () => {
    const idea = makeIdea({ id: 'i3', number: 3, title: 'Созревшая идея', status: 'matured' });
    const memberProject = makeProject({ id: 'p1', name: 'Альфа', role: 'member' });
    const memberClient = ideasClient({
      getProject: vi.fn().mockResolvedValue(memberProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi.fn().mockResolvedValue({ idea, messages: [] }),
    });
    const { unmount } = renderAt('/projects/p1/ideas?idea=i3', memberClient);
    const card = await screen.findByTestId('idea-card');
    expect(within(card).getByLabelText(ru['ideas.comment'])).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: ru['ideas.recordDecision'] })).toBeNull();
    unmount();

    const viewerProject = makeProject({ id: 'p1', name: 'Альфа', role: 'viewer' });
    const viewerClient = ideasClient({
      getProject: vi.fn().mockResolvedValue(viewerProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
    });
    renderAt('/projects/p1/ideas', viewerClient);
    await screen.findByTestId('idea-list');
    expect(screen.queryByRole('button', { name: ru['ideas.new'] })).toBeNull();
  });
});

describe('project ideas editing and history (PRJ-01.6 review)', () => {
  it('lets the author edit an idea with expected_version', async () => {
    const user = userEvent.setup();
    const idea = makeIdea({ id: 'i1', number: 1, title: 'Старое название', version: 3 });
    const memberProject = makeProject({ id: 'p1', name: 'Альфа', role: 'member' });
    const updated = makeIdea({ id: 'i1', number: 1, title: 'Новое название', version: 4 });
    const client = ideasClient({
      getProject: vi.fn().mockResolvedValue(memberProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi
        .fn()
        .mockResolvedValueOnce({ idea, messages: [], decisions: [] })
        .mockResolvedValue({ idea: updated, messages: [], decisions: [] }),
      updateIdea: vi.fn().mockResolvedValue({ idea: updated }),
    });
    renderAt('/projects/p1/ideas?idea=i1', client);

    await user.click(await screen.findByRole('button', { name: ru['ideas.edit'] }));
    const form = screen.getByTestId('idea-edit-form');
    const title = within(form).getByLabelText(ru['ideas.fieldTitle']);
    await user.clear(title);
    await user.type(title, 'Новое название');
    await user.click(within(form).getByRole('button', { name: ru['ideas.saveEdit'] }));

    expect(client.updateIdea).toHaveBeenCalledWith('i1', {
      expected_version: 3,
      title: 'Новое название',
      description: null,
      category: null,
    });
    await waitFor(() => expect(screen.queryByTestId('idea-edit-form')).toBeNull());
    expect(await screen.findByText(/Новое название/)).toBeInTheDocument();
  });

  it('hides editing from a non-author member and locks content of an accepted idea', async () => {
    const idea = makeIdea({ id: 'i1', number: 1, author_id: 'other-author', status: 'discussing' });
    const memberProject = makeProject({ id: 'p1', name: 'Альфа', role: 'member' });
    const memberClient = ideasClient({
      getProject: vi.fn().mockResolvedValue(memberProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi.fn().mockResolvedValue({ idea, messages: [], decisions: [] }),
    });
    const first = renderAt('/projects/p1/ideas?idea=i1', memberClient);
    const card = await screen.findByTestId('idea-card');
    expect(within(card).getByLabelText(ru['ideas.comment'])).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: ru['ideas.edit'] })).toBeNull();
    first.unmount();

    const accepted = makeIdea({ id: 'i2', number: 2, status: 'accepted', linked_task_id: 't7' });
    const acceptedClient = ideasClient({
      getProject: vi.fn().mockResolvedValue(ownerProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [accepted], total: 1 }),
      getIdea: vi.fn().mockResolvedValue({ idea: accepted, messages: [], decisions: [] }),
    });
    renderAt('/projects/p1/ideas?idea=i2', acceptedClient);
    const lockedCard = await screen.findByTestId('idea-card');
    expect(await within(lockedCard).findByTestId('idea-accepted-locked'))
      .toHaveTextContent(ru['ideas.acceptedLocked']);
    expect(within(lockedCard).queryByRole('button', { name: ru['ideas.edit'] })).toBeNull();
  });

  it('shows a version conflict on save, refreshes the idea and allows retry', async () => {
    const user = userEvent.setup();
    const idea = makeIdea({ id: 'i1', number: 1, title: 'Исходное', version: 2 });
    const fresh = makeIdea({ id: 'i1', number: 1, title: 'Чужая правка', version: 3 });
    const client = ideasClient({
      getProject: vi.fn().mockResolvedValue(ownerProject),
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi
        .fn()
        .mockResolvedValueOnce({ idea, messages: [], decisions: [] })
        .mockResolvedValue({ idea: fresh, messages: [], decisions: [] }),
      updateIdea: vi
        .fn()
        .mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale'))
        .mockResolvedValue({ idea: { ...fresh, title: 'Моя правка', version: 4 } }),
    });
    renderAt('/projects/p1/ideas?idea=i1', client);

    await user.click(await screen.findByRole('button', { name: ru['ideas.edit'] }));
    const form = screen.getByTestId('idea-edit-form');
    const title = within(form).getByLabelText(ru['ideas.fieldTitle']);
    await user.clear(title);
    await user.type(title, 'Моя правка');
    await user.click(within(form).getByRole('button', { name: ru['ideas.saveEdit'] }));

    expect(await within(form).findByRole('alert')).toHaveTextContent(ru['ideas.editConflict']);
    await waitFor(() => expect(client.getIdea).toHaveBeenCalledTimes(2));

    // Повторная попытка уходит уже с актуальной версией строки.
    await user.click(within(screen.getByTestId('idea-edit-form')).getByRole('button', {
      name: ru['ideas.saveEdit'],
    }));
    await waitFor(() => expect(client.updateIdea).toHaveBeenCalledTimes(2));
    expect((client.updateIdea as ReturnType<typeof vi.fn>).mock.calls[1][1])
      .toMatchObject({ expected_version: 3, title: 'Моя правка' });
  });

  it('renders the append-only decision history', async () => {
    const idea = makeIdea({ id: 'i1', number: 1, status: 'discussing' });
    const client = ideasClient({
      listIdeas: vi.fn().mockResolvedValue({ ideas: [idea], total: 1 }),
      getIdea: vi.fn().mockResolvedValue({
        idea,
        messages: [],
        decisions: [
          {
            id: 'd1', idea_id: 'i1', status: 'accepted', note: 'Берём в план',
            linked_task_id: 't7', decided_by: 'u1', decided_by_name: 'Владелец',
            decided_at: '2026-01-02T00:00:00+00:00',
          },
          {
            id: 'd2', idea_id: 'i1', status: 'discussing', note: 'Вернули на доработку',
            linked_task_id: null, decided_by: 'u1', decided_by_name: 'Владелец',
            decided_at: '2026-01-03T00:00:00+00:00',
          },
        ],
      }),
    });
    renderAt('/projects/p1/ideas?idea=i1', client);

    const history = await screen.findByTestId('idea-decisions');
    expect(within(history).getByText(ru['ideas.status.accepted'])).toBeInTheDocument();
    expect(within(history).getByText(ru['ideas.status.discussing'])).toBeInTheDocument();
    expect(within(history).getByText('Берём в план')).toBeInTheDocument();
    expect(within(history).getByText('Вернули на доработку')).toBeInTheDocument();
    expect(within(history).getByRole('link')).toHaveAttribute('href', '/tasks/t7');
  });
});
