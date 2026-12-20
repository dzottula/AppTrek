import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeProject,
  makeTask,
  testMe,
  testParticipant,
} from '../test-utils';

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

const project = makeProject();

describe('discussions', () => {
  it('posts a message with the discussion version', async () => {
    const user = userEvent.setup();
    const createMessage = vi.fn().mockResolvedValue({
      id: 'm2',
      discussion_id: 'd1',
      number: 2,
      author_participant_id: testParticipant.id,
      body: 'hello',
      current_revision: 1,
      created_at: '2026-01-01T00:00:00+00:00',
    });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      listTasks: vi.fn().mockResolvedValue([]),
      listDiscussions: vi.fn().mockResolvedValue([
        {
          id: 'd1',
          project_id: project.id,
          task_id: null,
          title: 'Sprint plan',
          version: 1,
          created_by: testParticipant.id,
          created_at: '2026-01-01T00:00:00+00:00',
          archived_at: null,
          archived: false,
        },
      ]),
      getDiscussion: vi.fn().mockResolvedValue({
        id: 'd1',
        project_id: project.id,
        task_id: null,
        title: 'Sprint plan',
        version: 1,
        created_by: testParticipant.id,
        created_at: '2026-01-01T00:00:00+00:00',
        archived_at: null,
        archived: false,
      }),
      listMessages: vi.fn().mockResolvedValue([
        {
          id: 'm1',
          discussion_id: 'd1',
          number: 1,
          author_participant_id: testParticipant.id,
          body: 'first',
          current_revision: 1,
          created_at: '2026-01-01T00:00:00+00:00',
        },
      ]),
      listProposals: vi.fn().mockResolvedValue([]),
      createMessage,
    });

    renderAt('/projects/p1/discussions', client);

    // Клик по всей карточке открывает сущность обсуждения.
    await user.click(await screen.findByText('Sprint plan'));

    // Переписка свёрнута по умолчанию; раскрываем её в карточке.
    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'discussion');
    await user.click(
      await screen.findByText(new RegExp(ru['discussions.showThread'])),
    );

    const box = await screen.findByLabelText(ru['discussions.newMessage']);
    await user.type(box, 'hello');
    await user.click(
      screen.getByRole('button', { name: ru['discussions.send'] }),
    );

    await waitFor(() =>
      expect(createMessage).toHaveBeenCalledWith('d1', {
        expected_version: 1,
        body: 'hello',
      }),
    );
  });
});

describe('pulse', () => {
  it('redirects the legacy /pulse path to the projects catalog', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
    });

    renderAt('/pulse', client);

    await screen.findByRole('heading', { name: ru['nav.projects'] });
  });
});

describe('board idea votes', () => {
  it('keeps voting off the kanban cards (CR-10)', async () => {
    const listVotes = vi.fn();
    const castVote = vi.fn();
    const client = makeApi({
      getProject: vi.fn().mockResolvedValue(project),
      listTasks: vi.fn().mockResolvedValue([makeTask({ state: 'idea' })]),
      listVotes,
      castVote,
    });

    renderAt(`/projects/${project.id}/board`, client);

    await screen.findByTestId('lane-idea');
    // Голосование убрано с канбана (CR-10): нет кнопки и счётчика на
    // карточках; серверный TaskVote и история не удаляются.
    expect(
      screen.queryByRole('button', { name: ru['pulse.vote'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['pulse.unvote'] }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(`${ru['pulse.votes']}:`)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listVotes).not.toHaveBeenCalled();
    expect(castVote).not.toHaveBeenCalled();
  });
});

describe('settings stop switches', () => {
  it('stops the installation from the confirmation dialog with a reason', async () => {
    const user = userEvent.setup();
    const stop = vi.fn().mockResolvedValue({
      installation: { stopped: true, reason: 'maintenance' },
      projects: [],
      participants: [],
    });
    const client = makeApi({
      getMe: vi.fn().mockResolvedValue({
        ...testMe,
        memberships: [
          { scope_kind: 'instance', scope_id: null, role: 'admin' },
        ],
      }),
      listProjects: vi.fn().mockResolvedValue([project]),
      getStopState: vi.fn().mockResolvedValue({
        installation: { stopped: false, reason: null },
        projects: [],
        participants: [],
      }),
      stop,
    });

    renderAt('/settings?section=security', client);

    await screen.findByRole('heading', { name: ru['settings.title'] });
    await user.click(await screen.findByTestId('open-stop-installation'));
    const dialog = await screen.findByRole('dialog', {
      name: ru['settings.stopInstallationTitle'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['settings.reason']),
      'maintenance',
    );
    await user.click(within(dialog).getByTestId('stop-installation'));

    await waitFor(() =>
      expect(stop).toHaveBeenCalledWith({
        scope: 'installation',
        reason: 'maintenance',
      }),
    );
  });
});
