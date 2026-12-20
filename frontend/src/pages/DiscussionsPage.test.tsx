import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject, makeTask, testParticipant } from '../test-utils';
import type { Discussion } from '../api/types';

const project = makeProject();

function makeDiscussion(
  overrides: Partial<Discussion> = {},
): Discussion {
  return {
    id: 'd1',
    project_id: project.id,
    task_id: null,
    title: 'Sprint plan',
    version: 1,
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    archived_at: null,
    archived: false,
    ...overrides,
  };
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

describe('discussions page (DISC-01, list)', () => {
  it('renders discussion cards with author, archive badge and task link', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([makeTask({ id: 't9', number: 3 })]),
      listDiscussions: vi.fn().mockResolvedValue([
        makeDiscussion(),
        makeDiscussion({
          id: 'd2',
          title: 'Old topic',
          archived: true,
          archived_at: '2026-01-02T00:00:00+00:00',
          task_id: 't9',
        }),
      ]),
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    expect(
      await screen.findByRole('heading', { name: ru['discussions.title'], level: 1 }),
    ).toBeInTheDocument();
    // По умолчанию видны только активные обсуждения.
    expect(await screen.findByText('Sprint plan')).toBeInTheDocument();
    expect(screen.queryByText('Old topic')).not.toBeInTheDocument();

    // Активный фильтр переключается на архив.
    await userEvent.setup().click(
      screen.getByRole('button', { name: ru['discussions.filterArchive'] }),
    );
    const card = await screen.findByText('Old topic');
    expect(card).toBeInTheDocument();
    expect(screen.getByText(ru['discussions.archive'])).toBeInTheDocument();
    expect(screen.queryByText('Sprint plan')).not.toBeInTheDocument();

    // Связанная задача показывается из реального списка задач проекта.
    expect(screen.getByText('#3 Task one')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: '#3 Task one' });
    expect(link).toHaveAttribute('href', '/tasks/t9');
  });

  it('filters by topic search and explains an empty result honestly', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([]),
      listDiscussions: vi.fn().mockResolvedValue([makeDiscussion()]),
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    await screen.findByText('Sprint plan');
    await user.type(
      screen.getByRole('searchbox', { name: ru['discussions.search'] }),
      'zzz',
    );
    expect(screen.getByText(ru['discussions.emptyFiltered'])).toBeInTheDocument();
    expect(screen.queryByText('Sprint plan')).not.toBeInTheDocument();

    await user.clear(
      screen.getByRole('searchbox', { name: ru['discussions.search'] }),
    );
    expect(await screen.findByText('Sprint plan')).toBeInTheDocument();
  });

  it('shows the votes tab as an honest unconnected state', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([]),
      listDiscussions: vi.fn().mockResolvedValue([]),
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    await user.click(
      await screen.findByRole('tab', { name: ru['discussions.tabVotes'] }),
    );
    expect(screen.getByText(ru['discussions.votesNotConnected'])).toBeInTheDocument();
    // Никаких фиктивных голосований не рисуется.
    expect(screen.queryByText(ru['pulse.vote'])).not.toBeInTheDocument();
  });

  it('creates a discussion with a real task link and opens its card', async () => {
    const user = userEvent.setup();
    const createDiscussion = vi
      .fn()
      .mockResolvedValue(makeDiscussion({ id: 'd-new', title: 'New topic' }));
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([makeTask({ id: 't1', number: 1 })]),
      listDiscussions: vi.fn().mockResolvedValue([makeDiscussion()]),
      getDiscussion: vi
        .fn()
        .mockResolvedValue(makeDiscussion({ id: 'd-new', title: 'New topic' })),
      createDiscussion,
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    await user.click(
      await screen.findByRole('button', { name: ru['discussions.new'] }),
    );

    await user.type(
      screen.getByLabelText(ru['discussions.titleField']),
      'New topic',
    );
    const taskSelect = screen.getByLabelText(ru['discussions.linkTask']);
    await user.selectOptions(taskSelect, 't1');
    await user.click(
      screen.getByRole('button', { name: ru['discussions.create'] }),
    );

    await waitFor(() =>
      expect(createDiscussion).toHaveBeenCalledWith(project.id, {
        title: 'New topic',
        task_id: 't1',
      }),
    );
    // Карточка созданного обсуждения открывается в панели по URL.
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'discussion');
    expect(drawer).toHaveAttribute('data-entity-id', 'd-new');
    // Внутри панели сначала идёт загрузка обсуждения — ждём заголовок.
    expect(
      await within(drawer).findByRole('heading', { name: 'New topic' }),
    ).toBeInTheDocument();
  });

  it('opens the discussion card by a click on the whole card', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([]),
      listDiscussions: vi.fn().mockResolvedValue([makeDiscussion()]),
      getDiscussion: vi.fn().mockResolvedValue(makeDiscussion()),
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    await user.click(await screen.findByText('Sprint plan'));

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'discussion');
    expect(drawer).toHaveAttribute('data-entity-id', 'd1');
  });

  it('shows an honest empty state when the project has no discussions', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([]),
      listDiscussions: vi.fn().mockResolvedValue([]),
    });

    renderAt(`/projects/${project.id}/discussions`, client);

    expect(
      await screen.findByText(
        `${ru['discussions.empty']} ${ru['discussions.emptyHint']}`,
      ),
    ).toBeInTheDocument();
  });
});
