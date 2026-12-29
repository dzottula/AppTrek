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
  it('показывает реальные задачи со статусом, приоритетом, исполнителем и ведёт в карточку', async () => {
    const tasks = [
      makeTask({ id: 't1', project_id: 'p1', number: 2, title: 'Собрать стратегию', state: 'in_progress',
        priority: 'high', assignee_participant_id: 'lead1' }),
      makeTask({ id: 't2', project_id: 'p1', number: 1, title: 'Черновик целей', state: 'idea' }),
    ];
    renderAt('/projects/p1/plan', makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      listTasks: vi.fn().mockResolvedValue(tasks),
    }));
    const panel = await screen.findByTestId('plan-tasks');
    expect(await within(panel).findByText(/#2 Собрать стратегию/)).toBeInTheDocument();
    const rows = panel.querySelectorAll('.plan-task');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('#2 Собрать стратегию');
    expect(rows[1].textContent).toContain('#1 Черновик целей');
    expect(within(panel).getByRole('link', { name: /#2 Собрать стратегию/ }))
      .toHaveAttribute('href', '/tasks/t1');
    expect(within(panel).getByRole('link', { name: /#1 Черновик целей/ }))
      .toHaveAttribute('href', '/tasks/t2');
    expect(within(panel).getByText(ru['staff.high'])).toBeInTheDocument();
    expect(within(panel).getByText(new RegExp(`Виктор`))).toBeInTheDocument();
    expect(within(panel).getByText(ru['board.column.inProgress'])).toBeInTheDocument();
    expect(within(panel).getByText(ru['plan.unassigned'], { exact: false })).toBeInTheDocument();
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
