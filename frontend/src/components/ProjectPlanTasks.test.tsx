import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject, makeTask } from '../test-utils';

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

const project = makeProject({
  id: 'p1', name: 'Альфа', role: 'owner',
  management: {
    lead_id: 'lead1', advisor_id: 'adv1', lead_version: 2, advisor_version: 1,
    policy_version: 1, mode: 'a2', effective_autonomy: 'a2', can_configure: true, blockers: [],
  },
  lead_candidates: [{ id: 'lead1', name: 'Виктор', kind: 'internal', handle: 'viktor', eligible: true }],
});

describe('План работ: область задач (PRJ-01.4)', () => {
  it('показывает иерархию, статус, приоритет и исполнителя с переходами в карточки', async () => {
    const tasks = [
      makeTask({ id: 't1', project_id: 'p1', number: 2, title: 'Собрать стратегию', state: 'in_progress',
        priority: 'high', assignee_participant_id: 'lead1' }),
      makeTask({ id: 't2', project_id: 'p1', number: 1, title: 'Черновик целей', state: 'idea', priority: 'normal' }),
    ];
    renderAt('/projects/p1/plan', makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      getTaskStructure: vi.fn().mockResolvedValue({
        directions: [{ id: 'ux', code: 'UX', name: 'Интерфейс', state: 'active',
          done: 0, total: 2, in_progress: 1, blocked: 0 }],
        tasks: tasks.map((task, index) => ({
          ...task, direction_id: 'ux', parent_task_id: index === 1 ? 't1' : null,
          blocked: false, dependencies: [], dependents: [], links: [], stages: [],
        })),
        plan: null, unassigned: { total: 0, done: 0, in_progress: 0, blocked: 0 },
      }),
    }));
    const panel = await screen.findByTestId('plan-tasks');
    expect(await within(panel).findByText(/#2 Собрать стратегию/)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: /UX — Интерфейс/ })).toBeInTheDocument();
    const rows = panel.querySelectorAll('.task-tree-rows li');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('#2 Собрать стратегию');
    expect(rows[1].textContent).toContain('#1 Черновик целей');
    expect(within(panel).getByRole('link', { name: /#2 Собрать стратегию/ }))
      .toHaveAttribute('href', '/tasks/t1');
    expect(within(panel).getByRole('link', { name: /#1 Черновик целей/ }))
      .toHaveAttribute('href', '/tasks/t2');
    expect(within(panel).getByText(ru['board.column.inProgress'])).toBeInTheDocument();
    expect(within(panel).getByText(ru['board.column.idea'])).toBeInTheDocument();
    expect(rows[1]).toHaveStyle({ paddingInlineStart: '0.9rem' });
    expect(within(rows[0] as HTMLElement).getByText(ru['staff.high'])).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByText(`${ru['staff.assignment']} · Виктор`)).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText(ru['staff.normal'])).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText(`${ru['staff.assignment']} · ${ru['plan.unassigned']}`)).toBeInTheDocument();
  });

  it('показывает честное пустое состояние, когда задач нет', async () => {
    renderAt('/projects/p1/plan', makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      listTasks: vi.fn().mockResolvedValue([]),
    }));
    const panel = await screen.findByTestId('plan-tasks');
    expect(await within(panel).findByText(ru['plan.tasksEmpty'])).toBeInTheDocument();
  });
});
