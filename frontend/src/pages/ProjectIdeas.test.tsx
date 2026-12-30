import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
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
