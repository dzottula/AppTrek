import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { managementChat } from '../api/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeDocument, makeProject, testParticipant } from '../test-utils';
import { PROJECT_SECTIONS_KEY } from '../app/projectSections';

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

const p1 = makeProject({ id: 'p1', name: 'Альфа', description: 'Первый проект' });
const p2 = makeProject({ id: 'p2', name: 'Бета' });

function twoProjects(overrides: Partial<Parameters<typeof makeApi>[0]> = {}) {
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([p1, p2]),
    getProject: vi
      .fn()
      .mockImplementation((id: string) => Promise.resolve(id === 'p2' ? p2 : p1)),
    listTasks: vi.fn().mockResolvedValue([]),
    listDocuments: vi.fn().mockResolvedValue([
      makeDocument({ id: 'doc1', project_id: 'p1', title: 'Паспорт проекта' }),
    ]),
    ...overrides,
  });
}

describe('project card (PRJ-01.2)', () => {
  it('shows the common header and the primary tabs with stable URLs', async () => {
    renderAt('/projects/p1/overview', twoProjects());

    const tabs = await screen.findByRole('navigation', {
      name: ru['projectTab.aria'],
    });
    const links = within(tabs)
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'));
    expect(links).toEqual([
      '/projects/p1/overview',
      '/projects/p1/strategy',
      '/projects/p1/plan',
      '/projects/p1/ideas',
      '/projects/p1/knowledge',
      '/projects/p1/team',
      '/projects/p1/statistics',
      '/projects/p1/settings',
    ]);
    expect(within(tabs).getByRole('link', { name: ru['projectTab.overview'] }))
      .toHaveAttribute('aria-current', 'page');
    expect(
      await screen.findByRole('heading', { name: 'Альфа', level: 1 }),
    ).toBeInTheDocument();
  });

  it('remembers the last section of each project and does not leak it between projects', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', twoProjects());
    await screen.findByTestId('board');

    // Переход на вкладку «Знания» запоминает раздел p1.
    await user.click(
      within(
        screen.getByRole('navigation', { name: ru['projectTab.aria'] }),
      ).getByRole('link', {
        name: ru['projectTab.knowledge'],
      }),
    );
    await screen.findByRole('heading', { name: ru['knowledgeTab.title'] });
    expect(JSON.parse(localStorage.getItem(PROJECT_SECTIONS_KEY) ?? '{}')).toMatchObject({
      p1: 'knowledge',
    });

    // p2 открывается со своим разделом (обзор), а не с разделом p1.
    await user.click(screen.getByRole('link', { name: 'Бета' }));
    await screen.findByTestId('project-overview');
    expect(
      screen.queryByRole('heading', { name: ru['knowledgeTab.title'] }),
    ).not.toBeInTheDocument();

    // Возврат к p1 восстанавливает его последний раздел.
    await user.click(screen.getByRole('link', { name: 'Альфа' }));
    await screen.findByRole('heading', { name: ru['knowledgeTab.title'] });
  });

  it('gives priority to the direct URL over the stored section', async () => {
    localStorage.setItem(PROJECT_SECTIONS_KEY, JSON.stringify({ p1: 'knowledge' }));
    renderAt('/projects/p1/board', twoProjects());

    expect(await screen.findByTestId('board')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(PROJECT_SECTIONS_KEY) ?? '{}')).toMatchObject({
      p1: 'board',
    });
  });

  it('redirects the project index to the remembered section', async () => {
    localStorage.setItem(PROJECT_SECTIONS_KEY, JSON.stringify({ p1: 'strategy' }));
    renderAt('/projects/p1', twoProjects());

    expect(await screen.findByTestId('project-strategy-tab')).toBeInTheDocument();
  });

  it('opens the Strategy tab with the persistent strategy session', async () => {
    const withManagement = makeProject({
      id: 'p1', name: 'Альфа', description: 'Первый проект', role: 'owner',
      management: {
        lead_id: null, advisor_id: null, lead_version: 1, advisor_version: 0,
        policy_version: 1, mode: 'a1', effective_autonomy: 'a1', can_configure: true, blockers: [],
      },
    });
    renderAt('/projects/p1/strategy', twoProjects({
      getProject: vi.fn().mockResolvedValue(withManagement),
    }));

    const tab = await screen.findByTestId('project-strategy-tab');
    expect(await screen.findByTestId('strategy-chat')).toBeInTheDocument();
    expect(await within(tab).findByTestId('chat-participant-lead')).toHaveTextContent(ru['strategy.notAssigned']);
  });

  it('prepares the full-size Knowledge container with the project id and keeps documents on their route', async () => {
    renderAt('/projects/p1/knowledge', twoProjects());

    expect(
      await screen.findByRole('heading', { name: ru['knowledgeTab.title'] }),
    ).toBeInTheDocument();
    const container = screen.getByTestId('project-knowledge-tab');
    expect(container).toHaveAttribute('data-project-id', 'p1');
    // KNOW-02.2: the PRJ contract survives — the documents route stays a hint
    // link, and the working library renders the project's document list.
    expect(
      within(container).getByRole('link', { name: ru['knowledgeTab.documentsLink'] }),
    ).toHaveAttribute('href', '/projects/p1/documents');
    expect(within(container).getByText(ru['knowledge.list'])).toBeInTheDocument();
    expect(await within(container).findByText('Паспорт проекта')).toBeInTheDocument();
    expect(screen.queryByTestId('documents-page')).toBeNull();
  });

  it('opens the Ideas tab with its empty state', async () => {
    renderAt('/projects/p1/ideas', twoProjects());
    expect(await screen.findByTestId('project-ideas')).toBeInTheDocument();
    expect(await screen.findByText(ru['ideas.empty'])).toBeInTheDocument();
    expect(
      screen.queryByRole('navigation', { name: ru['plan.subnavAria'] }),
    ).toBeNull();
  });

  it('keeps the plan workspace sub-navigation on plan and board sections', async () => {
    renderAt('/projects/p1/board', twoProjects());
    const subnav = await screen.findByRole('navigation', {
      name: ru['plan.subnavAria'],
    });
    expect(within(subnav).getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/projects/p1/plan', '/projects/p1/board']);
    const tabs = screen.getByRole('navigation', { name: ru['projectTab.aria'] });
    expect(within(tabs).getByRole('link', { name: ru['projectTab.plan'] }))
      .toHaveAttribute('aria-current', 'page');
    expect(within(subnav).getByRole('link', { name: ru['plan.subnavTasks'] }))
      .toHaveAttribute('aria-current', 'page');
  });

  it('shows documents on the legacy documents route too', async () => {
    renderAt('/projects/p1/documents', twoProjects());

    expect(
      await screen.findByRole('heading', { name: ru['documents.title'] }),
    ).toBeInTheDocument();
  });
});

describe('project plan tab', () => {
  it('shows project management with no premature planning actions', async () => {
    const project = makeProject({
      id: 'p1',
      name: 'Альфа',
      management: {
        lead_id: 'lead',
        lead_version: 1,
        advisor_id: 'expert',
        advisor_version: 1,
        policy_version: 2,
        mode: 'a2',
        effective_autonomy: 'a2',
        blockers: [],
        can_configure: false,
      },
    });
    renderAt(
      '/projects/p1/plan',
      twoProjects({ getProject: vi.fn().mockResolvedValue(project) }),
    );

    const panel = await screen.findByRole('region', { name: ru['management.title'] });
    expect(within(panel).getByText('expert')).toBeVisible();
    expect(within(panel).getByText(/A2 ·/)).toBeVisible();
    expect(within(panel).getByRole('link')).toHaveAttribute('href', '/projects/p1/team');
    expect(within(panel).queryByRole('button')).toBeNull();
  });

  it('opens the project chat and sends an explicit reply request', async () => {
    const user = userEvent.setup();
    const project = makeProject({
      id: 'p1',
      name: 'Альфа',
      role: 'owner',
      management: {
        lead_id: 'lead',
        lead_version: 2,
        advisor_id: null,
        advisor_version: 0,
        policy_version: 1,
        mode: 'a1',
        effective_autonomy: 'a1',
        blockers: ['advisor_missing'],
        can_configure: true,
      },
    });
    const data = {
      id: 'chat',
      lead_version: 2,
      lead_id: 'lead',
      owner: true,
      is_lead: false,
      active: true,
      messages: [],
      before: null,
      turn: null,
    };
    const read = vi.spyOn(managementChat, 'read').mockResolvedValue(data);
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    try {
      renderAt(
        '/projects/p1/plan',
        twoProjects({ getProject: vi.fn().mockResolvedValue(project) }),
      );
      await user.type(
        await screen.findByRole('textbox', { name: ru['mgchat.message'] }),
        'What is next?',
      );
      await user.click(screen.getByRole('button', { name: ru['mgchat.ask'] }));
      expect(read).toHaveBeenCalledWith('p1');
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(
        'p1',
        {
          body: 'What is next?',
          intent: 'request_reply',
          lead_version: 2,
          run_id: null,
        },
        expect.any(String),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('shows the honest not-connected state without management settings', async () => {
    renderAt('/projects/p1/plan', twoProjects());

    expect(await screen.findByText(ru['po.planNotConnected'])).toBeInTheDocument();
    expect(testParticipant.id).toBeTruthy();
  });
});
