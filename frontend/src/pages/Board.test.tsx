import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeProject,
  makeTask,
  makeTaskProposal,
  testParticipant,
} from '../test-utils';
import { BoardView } from './Board';
import type { Task, TaskState } from '../api/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function boardClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
) {
  return makeApi({
    getProject: vi.fn().mockResolvedValue(makeProject()),
    listTasks: vi.fn().mockResolvedValue([]),
    listProjectMembers: vi.fn().mockResolvedValue([
      {
        participant_id: testParticipant.id,
        scope_kind: 'project',
        scope_id: 'p1',
        role: 'owner',
        archived: false,
        created_at: '2026-01-01T00:00:00+00:00',
      },
    ]),
    listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    listTaskProposals: vi.fn().mockResolvedValue([]),
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('board view (kanban)', () => {
  it('places tasks into the five state columns with counters', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', title: 'Idea task', state: 'idea' }),
      makeTask({ id: 'b', title: 'Planned one', state: 'planned' }),
      makeTask({ id: 'c', title: 'Planned two', state: 'planned' }),
      makeTask({ id: 'd', title: 'Active task', state: 'in_progress' }),
      makeTask({ id: 'e', title: 'Review task', state: 'in_review' }),
      makeTask({ id: 'f', title: 'Done task', state: 'done' }),
    ];

    render(
      <I18nProvider>
        <MemoryRouter>
          <BoardView tasks={tasks} />
        </MemoryRouter>
      </I18nProvider>,
    );

    const lanes: Record<TaskState, HTMLElement> = {
      idea: screen.getByTestId('lane-idea'),
      planned: screen.getByTestId('lane-planned'),
      in_progress: screen.getByTestId('lane-in_progress'),
      in_review: screen.getByTestId('lane-in_review'),
      done: screen.getByTestId('lane-done'),
    };

    expect(within(lanes.idea).getByText('Idea task')).toBeInTheDocument();
    expect(within(lanes.planned).getByText('Planned one')).toBeInTheDocument();
    expect(within(lanes.planned).getByText('Planned two')).toBeInTheDocument();
    expect(
      within(lanes.in_progress).getByText('Active task'),
    ).toBeInTheDocument();
    expect(
      within(lanes.in_review).getByText('Review task'),
    ).toBeInTheDocument();
    expect(within(lanes.done).getByText('Done task')).toBeInTheDocument();

    expect(
      within(lanes.planned).getByText('2', { selector: '.lane-count' }),
    ).toBeInTheDocument();
    expect(
      within(lanes.idea).getByText('1', { selector: '.lane-count' }),
    ).toBeInTheDocument();
    expect(within(lanes.idea).queryByText('Planned one')).not.toBeInTheDocument();
  });
});

describe('board page', () => {
  it('creates a task from a lane and requests the plan command for the planned column', async () => {
    const user = userEvent.setup();
    const base = [makeTask({ id: 't1', title: 'Idea task', state: 'idea' })];
    const planned = makeTask({
      id: 't9',
      number: 9,
      title: 'Fresh task',
      state: 'planned',
      version: 2,
    });
    const createTask = vi
      .fn()
      .mockResolvedValue(makeTask({ id: 't9', number: 9, title: 'Fresh task' }));
    const runTaskCommand = vi.fn().mockResolvedValue(planned);
    const client = boardClient({
      listTasks: vi
        .fn()
        .mockResolvedValueOnce(base)
        .mockResolvedValue([...base, planned]),
      createTask,
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    await user.click(
      await screen.findByRole('button', {
        name: `${ru['board.newTask']} — ${ru['board.column.planned']}`,
      }),
    );
    expect(
      await screen.findByText(
        ru['board.newTaskIn'].replace('{stage}', ru['board.column.planned']),
      ),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText(ru['board.taskTitle']), 'Fresh task');
    await user.click(screen.getByRole('button', { name: ru['board.create'] }));

    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith('p1', {
        title: 'Fresh task',
        description: null,
        risk: 'low',
        autonomy: 'a1',
        formality: 'l1',
      }),
    );
    // Создание возможно только в «Идее»; перевод в план — отдельная команда.
    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t9', {
        command: 'plan',
        expected_version: 1,
      }),
    );
    await screen.findByText('Fresh task');
    expect(
      within(screen.getByTestId('lane-planned')).getByText('Fresh task'),
    ).toBeInTheDocument();
  });

  it('offers creation only in the lanes the server accepts (CR-13)', async () => {
    const client = boardClient();

    renderAt('/projects/p1/board', client);

    await screen.findByTestId('lane-idea');
    // «Идея» и «В план» — реальные переходы создания.
    for (const [lane, label] of [
      ['idea', ru['board.column.idea']],
      ['planned', ru['board.column.planned']],
    ] as const) {
      expect(
        within(screen.getByTestId(`lane-${lane}`)).getByRole('button', {
          name: `${ru['board.newTask']} — ${label}`,
        }),
      ).toBeInTheDocument();
    }
    // Остальные колонки пополняются переходами, а не созданием: кнопки нет,
    // задача не создаётся тихо в «Идее» с предупреждением после операции.
    for (const lane of ['in_progress', 'in_review', 'done'] as TaskState[]) {
      expect(
        within(screen.getByTestId(`lane-${lane}`)).queryByRole('button', {
          name: new RegExp(ru['board.newTask']),
        }),
      ).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: ru['board.createTask'] })).toBeInTheDocument();
  });

  it('reports honestly when the planned transfer fails after creation', async () => {
    const user = userEvent.setup();
    const createdTask = makeTask({
      id: 't9',
      number: 9,
      title: 'Fresh task',
      version: 2,
    });
    let tasks: Task[] = [];
    const listTasks = vi.fn(async () => tasks);
    const createTask = vi.fn(async () => {
      tasks = [createdTask];
      return createdTask;
    });
    const runTaskCommand = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'stale_version', 'changed'));
    const client = boardClient({ listTasks, createTask, runTaskCommand });

    renderAt('/projects/p1/board', client);

    await user.click(
      await screen.findByRole('button', {
        name: `${ru['board.newTask']} — ${ru['board.column.planned']}`,
      }),
    );
    await user.type(screen.getByLabelText(ru['board.taskTitle']), 'Fresh task');
    await user.click(screen.getByRole('button', { name: ru['board.create'] }));

    // Создание выполнено, перевод — нет: честное сообщение, задача в «Идее».
    await waitFor(() => expect(createTask).toHaveBeenCalled());
    expect(
      await screen.findByText(new RegExp(ru['board.createdInIdeaPlanFail'])),
    ).toBeInTheDocument();
    expect(
      await within(screen.getByTestId('lane-idea')).findByText('Fresh task'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('lane-planned')).queryByText('Fresh task'),
    ).not.toBeInTheDocument();
  });

  it('filters tasks by search, assignee and risk', async () => {
    const user = userEvent.setup();
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          number: 1,
          title: 'Alpha work',
          state: 'idea',
          assignee_participant_id: testParticipant.id,
        }),
        makeTask({ id: 't2', number: 2, title: 'Beta work', state: 'idea' }),
        makeTask({
          id: 't3',
          number: 3,
          title: 'Gamma work',
          state: 'planned',
          risk: 'high',
          assignee_participant_id: testParticipant.id,
        }),
      ]),
    });

    renderAt('/projects/p1/board', client);

    await screen.findByText('Alpha work');

    // Поиск по названию.
    await user.type(
      screen.getByRole('searchbox', { name: ru['board.search'] }),
      'Beta',
    );
    expect(screen.getByText('Beta work')).toBeInTheDocument();
    expect(screen.queryByText('Alpha work')).not.toBeInTheDocument();

    await user.clear(
      screen.getByRole('searchbox', { name: ru['board.search'] }),
    );

    // Фильтр по исполнителю.
    await user.selectOptions(
      screen.getByRole('combobox', { name: ru['board.filterAssignee'] }),
      testParticipant.id,
    );
    expect(screen.getByText('Alpha work')).toBeInTheDocument();
    expect(screen.getByText('Gamma work')).toBeInTheDocument();
    expect(screen.queryByText('Beta work')).not.toBeInTheDocument();

    // Фильтр по приоритету/риску.
    await user.selectOptions(
      screen.getByRole('combobox', { name: ru['board.filterRisk'] }),
      'high',
    );
    expect(screen.queryByText('Alpha work')).not.toBeInTheDocument();
    expect(screen.getByText('Gamma work')).toBeInTheDocument();
  });

  it('reads the stage filter from the URL and clears it with the chip', async () => {
    const user = userEvent.setup();
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({ id: 't1', number: 1, title: 'Idea task', state: 'idea' }),
        makeTask({
          id: 't2',
          number: 2,
          title: 'Planned task',
          state: 'planned',
        }),
      ]),
    });

    renderAt('/projects/p1/board?stage=idea', client);

    await screen.findByText('Idea task');
    // Стадийный фильтр из URL: плановые задачи скрыты.
    expect(screen.queryByText('Planned task')).not.toBeInTheDocument();

    const chip = screen.getByRole('button', {
      name: `${ru['board.stageFilter']}: ${ru['board.column.idea']} — ${ru['board.clearStageFilter']}`,
    });
    await user.click(chip);

    expect(
      await within(screen.getByTestId('lane-planned')).findByText(
        'Planned task',
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: `${ru['board.stageFilter']}: ${ru['board.column.idea']} — ${ru['board.clearStageFilter']}`,
      }),
    ).not.toBeInTheDocument();
  });

  it('does not render idea voting on the kanban and does not request votes (CR-10)', async () => {
    const listVotes = vi.fn();
    const castVote = vi.fn();
    const client = boardClient({
      listTasks: vi
        .fn()
        .mockResolvedValue([makeTask({ id: 't1', state: 'idea' })]),
      listVotes,
      castVote,
    });

    renderAt('/projects/p1/board', client);

    const lane = await screen.findByTestId('lane-idea');
    await within(lane).findByText('Task one');
    // Голосование за задачи убрано с канбана (CR-10): нет кнопки, счётчика
    // и N+1 запроса listVotes на каждую идею.
    expect(
      within(lane).queryByRole('button', { name: ru['pulse.vote'] }),
    ).not.toBeInTheDocument();
    expect(
      within(lane).queryByRole('button', { name: ru['pulse.unvote'] }),
    ).not.toBeInTheDocument();
    expect(within(lane).queryByText(`${ru['pulse.votes']}:`)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listVotes).not.toHaveBeenCalled();
    expect(castVote).not.toHaveBeenCalled();
  });

  it('requests the server transition on drop with the right command and version', async () => {
    const base = [makeTask({ id: 't1', title: 'Idea task', state: 'idea', version: 1 })];
    const planned = makeTask({
      id: 't1',
      title: 'Idea task',
      state: 'planned',
      version: 2,
    });
    const runTaskCommand = vi.fn().mockResolvedValue(planned);
    const client = boardClient({
      listTasks: vi
        .fn()
        .mockResolvedValueOnce(base)
        .mockResolvedValue([planned]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const ideaLane = await screen.findByTestId('lane-idea');
    const card = await within(ideaLane).findByText('Idea task');
    fireEvent.dragStart(card.closest('.task-card')!);
    fireEvent.drop(screen.getByTestId('lane-planned'));

    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t1', {
        command: 'plan',
        expected_version: 1,
      }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId('lane-planned')).getByText('Idea task'),
      ).toBeInTheDocument(),
    );
  });

  it('keeps the card in its actual lane when the server rejects the move', async () => {
    const listTasks = vi
      .fn()
      .mockResolvedValue([
        makeTask({ id: 't1', title: 'Idea task', state: 'idea', version: 1 }),
      ]);
    const runTaskCommand = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'stale_version', 'changed'));
    const client = boardClient({ listTasks, runTaskCommand });

    renderAt('/projects/p1/board', client);

    const ideaLane = await screen.findByTestId('lane-idea');
    const card = await within(ideaLane).findByText('Idea task');
    fireEvent.dragStart(card.closest('.task-card')!);
    fireEvent.drop(screen.getByTestId('lane-planned'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ru['error.stale_version']);
    expect(
      await within(screen.getByTestId('lane-idea')).findByText('Idea task'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('lane-planned')).queryByText('Idea task'),
    ).not.toBeInTheDocument();
  });

  it('explains an impossible move without asking the server', async () => {
    const runTaskCommand = vi.fn();
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({ id: 't1', title: 'Idea task', state: 'idea' }),
      ]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const ideaLane = await screen.findByTestId('lane-idea');
    const card = await within(ideaLane).findByText('Idea task');
    fireEvent.dragStart(card.closest('.task-card')!);
    fireEvent.drop(screen.getByTestId('lane-done'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      ru['board.moveNotAllowed']
        .replace('{from}', ru['board.column.idea'])
        .replace('{to}', ru['board.column.done']),
    );
    expect(runTaskCommand).not.toHaveBeenCalled();
  });

  it('offers the same transitions from the accessible move menu', async () => {
    const user = userEvent.setup();
    const runTaskCommand = vi.fn().mockResolvedValue(
      makeTask({ id: 't1', state: 'in_progress', version: 2 }),
    );
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          title: 'Planned task',
          state: 'planned',
          version: 1,
        }),
      ]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const menu = await screen.findByRole('combobox', {
      name: `${ru['board.move']} (#1)`,
    });
    await user.selectOptions(menu, 'in_progress');

    // Задача без исполнителя: сначала явный выбор (CR-13), затем команда.
    const dialog = await screen.findByRole('dialog', {
      name: ru['board.assigneeDialogTitle'],
    });
    expect(runTaskCommand).not.toHaveBeenCalled();
    await user.selectOptions(
      within(dialog).getByLabelText(ru['board.filterAssignee']),
      testParticipant.id,
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['command.start'] }),
    );

    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t1', {
        command: 'start',
        expected_version: 1,
        assignee_participant_id: testParticipant.id,
      }),
    );
    // Сервер отклонил бы переход, если задача уже сменена; мок возвращает
    // фактическую стадию — перечитанные задачи остаются в своей колонке.
    expect(
      within(screen.getByTestId('lane-planned')).getByText('Planned task'),
    ).toBeInTheDocument();
  });

  it('keeps the existing assignee when starting an assigned task', async () => {
    const user = userEvent.setup();
    const assigneeId = '33333333-3333-3333-3333-333333333333';
    const runTaskCommand = vi.fn().mockResolvedValue(
      makeTask({ id: 't1', state: 'in_progress', version: 2 }),
    );
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          title: 'Assigned task',
          state: 'planned',
          version: 1,
          assignee_participant_id: assigneeId,
        }),
      ]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const menu = await screen.findByRole('combobox', {
      name: `${ru['board.move']} (#1)`,
    });
    await user.selectOptions(menu, 'in_progress');

    // Исполнитель уже назначен: команда уходит сразу, никого не подменяя.
    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t1', {
        command: 'start',
        expected_version: 1,
        assignee_participant_id: assigneeId,
      }),
    );
    expect(
      screen.queryByRole('dialog', { name: ru['board.assigneeDialogTitle'] }),
    ).not.toBeInTheDocument();
  });

  it('renders the list view with columns and rows opening the task', async () => {
    const user = userEvent.setup();
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          number: 1,
          title: 'Listed task',
          state: 'in_progress',
          assignee_participant_id: testParticipant.id,
          updated_at: '2026-01-02T00:00:00+00:00',
        }),
      ]),
    });

    renderAt('/projects/p1/board', client);

    await screen.findByText('Listed task');
    await user.click(
      screen.getByRole('tab', { name: ru['board.viewList'] }),
    );

    const table = screen.getByRole('table', { name: ru['board.heading'] });
    expect(table).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colId'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colTitle'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colState'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colRisk'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colAssignee'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: ru['board.colUpdated'] }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('link', { name: 'Listed task' }),
    ).toHaveAttribute('href', '/tasks/t1');
    expect(within(table).getByText('Owner')).toBeInTheDocument();
  });

  it('approves a colleague proposal and shows the created task link', async () => {
    const user = userEvent.setup();
    const approveTaskProposal = vi.fn().mockResolvedValue({
      proposal: makeTaskProposal({ status: 'accepted', created_task_id: 't9' }),
      task: makeTask({ id: 't9', number: 9 }),
    });
    const client = boardClient({
      listTaskProposals: vi
        .fn()
        .mockResolvedValue([makeTaskProposal({ id: 'tp1' })]),
      approveTaskProposal,
    });

    renderAt('/projects/p1/board', client);

    await user.click(
      await screen.findByText(ru['board.proposalsTitle']),
    );
    await screen.findByText('Proposed task');
    await user.click(
      screen.getByRole('button', { name: ru['taskProposals.approve'] }),
    );

    await waitFor(() =>
      expect(approveTaskProposal).toHaveBeenCalledWith('tp1'),
    );
    expect(
      await screen.findByText(ru['taskProposals.approved']),
    ).toBeInTheDocument();
    // Ссылка показывает номер задачи, ведёт на карточку.
    const link = screen.getByRole('link', { name: '#9' });
    expect(link).toHaveAttribute('href', '/tasks/t9');
  });

  it('rejects a proposal honestly and reports server errors', async () => {
    const user = userEvent.setup();
    const rejectTaskProposal = vi
      .fn()
      .mockRejectedValue(
        new ApiError(403, 'insufficient_role', 'not allowed'),
      );
    const client = boardClient({
      listTaskProposals: vi
        .fn()
        .mockResolvedValue([makeTaskProposal({ id: 'tp1' })]),
      rejectTaskProposal,
    });

    renderAt('/projects/p1/board', client);

    await user.click(await screen.findByText(ru['board.proposalsTitle']));
    await user.click(
      await screen.findByRole('button', { name: ru['taskProposals.reject'] }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ru['error.insufficient_role']);
    // Предложение остаётся открытым: сервер решение не принял.
    expect(screen.getByText('Proposed task')).toBeInTheDocument();
  });

  it('keeps an empty proposals panel honest', async () => {
    const client = boardClient({
      listTaskProposals: vi.fn().mockResolvedValue([]),
    });

    renderAt('/projects/p1/board', client);

    await userEvent.setup().click(
      await screen.findByText(ru['board.proposalsTitle']),
    );
    expect(await screen.findByText(ru['taskProposals.empty'])).toBeInTheDocument();
  });

  it('shows a note when the participant list is unavailable', async () => {
    const client = boardClient({
      listProjectMembers: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      listParticipants: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          title: 'Assigned task',
          state: 'planned',
          assignee_participant_id: '12345678-1234-1234-1234-1234567890ab',
        }),
      ]),
    });

    renderAt('/projects/p1/board', client);

    expect(await screen.findByText('Assigned task')).toBeInTheDocument();
    // Нет участников — короткий id вместо выдуманного имени.
    expect(screen.getByText('12345678')).toBeInTheDocument();
    expect(screen.getByText(ru['pt.participantsNote'])).toBeInTheDocument();
    // Фильтр исполнителя не содержит выдуманных участников.
    const assigneeSelect = screen.getByRole('combobox', {
      name: ru['board.filterAssignee'],
    });
    expect(assigneeSelect).toHaveLength(1);
  });

  it('asks explicitly who takes an unassigned task into work (CR-13)', async () => {
    const user = userEvent.setup();
    const runTaskCommand = vi.fn().mockResolvedValue(
      makeTask({ id: 't1', state: 'in_progress', version: 2 }),
    );
    const client = boardClient({
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          title: 'Unassigned task',
          state: 'planned',
          version: 1,
          assignee_participant_id: null,
        }),
      ]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const menu = await screen.findByRole('combobox', {
      name: `${ru['board.move']} (#1)`,
    });
    await user.selectOptions(menu, 'in_progress');

    // Без явного выбора команда не отправляется: текущий пользователь не
    // подставляется молча (CR-13).
    const dialog = await screen.findByRole('dialog', {
      name: ru['board.assigneeDialogTitle'],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runTaskCommand).not.toHaveBeenCalled();

    await user.selectOptions(
      within(dialog).getByLabelText(ru['board.filterAssignee']),
      testParticipant.id,
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['command.start'] }),
    );

    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t1', {
        command: 'start',
        expected_version: 1,
        assignee_participant_id: testParticipant.id,
      }),
    );
  });

  it('blocks the start dialog when participants are unavailable', async () => {
    const user = userEvent.setup();
    const runTaskCommand = vi.fn();
    const client = boardClient({
      listProjectMembers: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      listParticipants: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'insufficient_role', 'no')),
      listTasks: vi.fn().mockResolvedValue([
        makeTask({
          id: 't1',
          title: 'Unassigned task',
          state: 'planned',
          version: 1,
          assignee_participant_id: null,
        }),
      ]),
      runTaskCommand,
    });

    renderAt('/projects/p1/board', client);

    const menu = await screen.findByRole('combobox', {
      name: `${ru['board.move']} (#1)`,
    });
    await user.selectOptions(menu, 'in_progress');

    const dialog = await screen.findByRole('dialog', {
      name: ru['board.assigneeDialogTitle'],
    });
    expect(
      await within(dialog).findByText(ru['board.assigneeUnavailable']),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: ru['command.start'] }),
    ).toBeDisabled();
    expect(runTaskCommand).not.toHaveBeenCalled();
  });
});

describe('CR-03: races on project switch with deferred answers', () => {
  it('a late board answer for the previous project never wins', async () => {
    const user = userEvent.setup();
    const p1 = makeProject({ id: 'p1', name: 'Альфа' });
    const p2 = makeProject({ id: 'p2', name: 'Бета' });
    const slowP1Tasks = deferred<Task[]>();
    const listTasks = vi
      .fn()
      .mockImplementation((projectId: string) =>
        projectId === 'p1'
          ? slowP1Tasks.promise
          : Promise.resolve([
              makeTask({
                id: 't2',
                project_id: 'p2',
                number: 2,
                title: 'Бета-задача',
              }),
            ]),
      );
    const getProject = vi
      .fn()
      .mockImplementation((projectId: string) =>
        Promise.resolve(projectId === 'p1' ? p1 : p2),
      );
    const client = boardClient({
      listProjects: vi.fn().mockResolvedValue([p1, p2]),
      getProject,
      listTasks,
    });

    localStorage.clear();
    renderAt('/projects/p1/board', client);

    // Смена проекта, пока загрузка p1 ещё в полёте: p2 открывается со своим
    // разделом (обзор), затем переходим на его доску.
    await user.click(await screen.findByRole('link', { name: 'Бета' }));
    await screen.findByTestId('project-overview');
    await user.click(await screen.findByRole('link', { name: ru['projectTab.plan'] }));
    await user.click(await screen.findByRole('link', { name: ru['plan.subnavTasks'] }));

    expect(await screen.findByText('Бета-задача')).toBeInTheDocument();

    // Поздний ответ p1 не подменяет данные p2 (latest-wins, CR-03).
    slowP1Tasks.resolve([makeTask({ id: 't1', title: 'Альфа-задача' })]);
    await waitFor(() => expect(listTasks).toHaveBeenCalledWith('p2'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('Альфа-задача')).not.toBeInTheDocument();
    expect(screen.getByText('Бета-задача')).toBeInTheDocument();
  }, 30000);

  it('a pending move of the previous project writes nothing after the switch', async () => {
    const user = userEvent.setup();
    const p1 = makeProject({ id: 'p1', name: 'Альфа' });
    const p2 = makeProject({ id: 'p2', name: 'Бета' });
    const slowMove = deferred();
    const runTaskCommand = vi.fn().mockImplementation(() => slowMove.promise);
    const listTasks = vi
      .fn()
      .mockImplementation((projectId: string) =>
        Promise.resolve(
          projectId === 'p1'
            ? [
                makeTask({
                  id: 't1',
                  project_id: 'p1',
                  number: 1,
                  title: 'Альфа-задача',
                  state: 'planned',
                  assignee_participant_id: testParticipant.id,
                }),
              ]
            : [
                makeTask({
                  id: 't2',
                  project_id: 'p2',
                  number: 2,
                  title: 'Бета-задача',
                }),
              ],
        ),
      );
    const client = boardClient({
      listProjects: vi.fn().mockResolvedValue([p1, p2]),
      getProject: vi
        .fn()
        .mockImplementation((projectId: string) =>
          Promise.resolve(projectId === 'p1' ? p1 : p2),
        ),
      listTasks,
      runTaskCommand,
    });

    localStorage.clear();
    renderAt('/projects/p1/board', client);
    await screen.findByText('Альфа-задача');

    // Запрос перевода задачи проекта p1 в работу.
    const menu = await screen.findByRole('combobox', {
      name: `${ru['board.move']} (#1)`,
    });
    await user.selectOptions(menu, 'in_progress');
    await waitFor(() => expect(runTaskCommand).toHaveBeenCalledTimes(1));

    // Пока команда в полёте — смена проекта: p2 открывается на обзоре,
    // затем переходим на его доску.
    await user.click(await screen.findByRole('link', { name: 'Бета' }));
    await screen.findByTestId('project-overview');
    await user.click(await screen.findByRole('link', { name: ru['projectTab.plan'] }));
    await user.click(await screen.findByRole('link', { name: ru['plan.subnavTasks'] }));
    expect(await screen.findByText('Бета-задача')).toBeInTheDocument();

    // Команда p1 завершается: ни перечитки p1, ни карточек p1 на доске p2.
    slowMove.resolve(makeTask({ id: 't1', state: 'in_progress' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('Альфа-задача')).not.toBeInTheDocument();
    const p1Calls = listTasks.mock.calls.filter(
      (call) => call[0] === 'p1',
    ).length;
    expect(p1Calls).toBe(1);
  }, 30000);
});
