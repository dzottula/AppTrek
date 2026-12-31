import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject, testMe } from '../test-utils';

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
  document.documentElement.removeAttribute('data-theme');
});

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('sidebar navigation (NAV-01)', () => {
  it('shows exactly the three top items in the specified order', async () => {
    renderAt('/projects', makeApi());

    const nav = await screen.findByRole('navigation', {
      name: ru['nav.primary'],
    });
    const links = Array.from(nav.querySelectorAll('a')).map(
      (link) => link.textContent,
    );
    expect(links).toEqual([
      ru['nav.home'],
      ru['nav.myWork'],
      ru['nav.projects'],
    ]);
  });

  it('has no permanent search field or project-create button in the sidebar', async () => {
    renderAt('/projects', makeApi());

    await screen.findByRole('navigation', { name: ru['nav.primary'] });
    const sidebar = document.getElementById('app-sidebar');
    expect(sidebar).not.toBeNull();
    expect(
      sidebar!.querySelector(`input[placeholder="${ru['shell.projectSearch']}"]`),
    ).toBeNull();
    expect(
      sidebar!.querySelector(`input[type="search"]`),
    ).toBeNull();
    expect(sidebar!.textContent).not.toContain(ru['projects.new']);
  });
});

describe('sidebar project list (PRJ-01.2)', () => {
  const p1 = makeProject({ id: 'p1', name: 'Альфа', description: 'Первый' });
  const p2 = makeProject({ id: 'p2', name: 'Бета', description: 'Второй' });
  const p3 = makeProject({ id: 'p3', name: 'Гамма', description: 'Третий' });
  const archived = makeProject({ id: 'p9', name: 'Архив', archived: true });

  function clientWith(overrides: Partial<ReturnType<typeof makeApi>> = {}) {
    return makeApi({
      listProjects: vi
        .fn()
        .mockResolvedValue([p1, p2, p3, archived]),
      getProject: vi
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve([p1, p2, p3, archived].find((p) => p.id === id) ?? p1),
        ),
      listTasks: vi.fn().mockResolvedValue([]),
      listDocuments: vi.fn().mockResolvedValue([]),
      ...overrides,
    });
  }

  it('lists active projects, highlights the current one and excludes archived', async () => {
    renderAt('/projects/p1/board', clientWith());
    const list = await screen.findByTestId('sidebar-projects');
    await within(list).findByRole('link', { name: p1.name });
    const activeLinks = within(list)
      .getAllByRole('link')
      .filter((link) => !link.getAttribute('href')?.startsWith('/projects?'));
    expect(activeLinks).toHaveLength(3);
    for (const name of [p1.name, p2.name, p3.name]) {
      expect(within(list).getByRole('link', { name })).toBeInTheDocument();
    }
    expect(within(list).queryByText(archived.name)).not.toBeInTheDocument();
    expect(within(list).getByRole('link', { name: p1.name })).toHaveClass('active');
    expect(within(list).getByRole('link', { name: p2.name })).not.toHaveClass('active');
  });

  it('provides project creation and archive entry points', async () => {
    renderAt('/projects/p1/board', clientWith());
    const list = await screen.findByTestId('sidebar-projects');
    expect(
      within(list).getByRole('link', { name: ru['projects.new'] }),
    ).toHaveAttribute('href', '/projects?create=1');
    expect(
      within(list).getByRole('link', { name: ru['shell.projectsArchive'] }),
    ).toHaveAttribute('href', '/projects?filter=archive');
  });

  it('opens the target project section instead of carrying the current one', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', clientWith());
    await screen.findByTestId('board');
    // У проекта p2 нет сохранённого раздела — открывается обзор, а не доска p1.
    await user.click(await screen.findByRole('link', { name: p2.name }));
    expect(await screen.findByTestId('project-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('board')).not.toBeInTheDocument();
  });

  it('returns to p1 with its remembered board section', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', clientWith());
    await screen.findByTestId('board');
    await user.click(screen.getByRole('link', { name: p2.name }));
    await screen.findByTestId('project-overview');
    await user.click(screen.getByRole('link', { name: p1.name }));
    expect(await screen.findByTestId('board')).toBeInTheDocument();
  });
});

describe('profile menu (NAV-03)', () => {
  function clientWith(logout: () => Promise<void>) {
    return makeApi({
      listProjects: vi.fn().mockResolvedValue([]),
      getMe: vi.fn().mockResolvedValue(testMe),
      logout,
    });
  }

  it('opens on click, lists the specified items and closes on Escape', async () => {
    const user = userEvent.setup();
    renderAt('/projects', clientWith(vi.fn().mockResolvedValue(undefined)));

    const button = await screen.findByRole('button', {
      name: ru['shell.profileMenu'],
    });
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');

    const menu = screen.getByRole('menu', { name: ru['shell.profileMenu'] });
    const items = Array.from(menu.querySelectorAll('a, button')).map(
      (item) => item.textContent,
    );
    expect(items).toEqual([
      expect.stringContaining('@owner'),
      ru['nav.team'],
      ru['nav.skills'],
      ru['nav.knowledge'],
      ru['nav.globalStatistics'],
      ru['nav.logs'],
      ru['nav.settings'],
      ru['auth.logout'],
    ]);

    await user.keyboard('{Escape}');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('highlights the current route in the profile menu like the sidebar', async () => {
    renderAt('/settings', clientWith(vi.fn().mockResolvedValue(undefined)));

    const settingsItem = await screen.findByRole('menuitem', {
      name: ru['nav.settings'],
    });
    expect(settingsItem).toHaveClass('nav', 'active');
    const teamItem = screen.getByRole('menuitem', { name: ru['nav.team'] });
    expect(teamItem).not.toHaveClass('active');
  });

  it('moves the keyboard focus through the menu with arrow keys', async () => {
    const user = userEvent.setup();
    renderAt('/projects', clientWith(vi.fn().mockResolvedValue(undefined)));

    await user.click(
      await screen.findByRole('button', { name: ru['shell.profileMenu'] }),
    );
    await user.keyboard('{ArrowDown}');

    const firstItem = screen.getByRole('menu', {
      name: ru['shell.profileMenu'],
    }).querySelector('a');
    expect(firstItem).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    const items = screen
      .getByRole('menu', { name: ru['shell.profileMenu'] })
      .querySelectorAll('a, button');
    expect(items[1]).toHaveFocus();
  });

  it('logs out through the real logout() and lands on /login', async () => {
    const user = userEvent.setup();
    const logout = vi.fn().mockResolvedValue(undefined);
    renderAt('/projects', clientWith(logout));

    await user.click(
      await screen.findByRole('button', { name: ru['shell.profileMenu'] }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: ru['auth.logout'] }),
    );

    expect(logout).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole('heading', { name: ru['auth.login.title'] }),
    ).toBeInTheDocument();
  });
});

describe('honest placeholders', () => {
  it('keeps the skills placeholder honest, while knowledge renders the real library with an honest empty state', async () => {
    const { unmount } = renderAt('/skills', makeApi());

    const skills = await screen.findByTestId('skills-unavailable');
    expect(skills).toHaveTextContent(ru['skills.apiMissing']);
    expect(skills).toHaveTextContent(ru['skills.emptyNote']);
    unmount();

    renderAt('/knowledge', makeApi());

    // KNOW-02.2: the knowledge section is the working library now — with no
    // projects it still refuses to show fabricated documents.
    expect(
      await screen.findByRole('heading', { name: ru['knowledge.title'] }),
    ).toBeInTheDocument();
    expect(await screen.findByText(ru['knowledge.noProjects'])).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('the global overview shows the honest pulse state and no fake events', async () => {
    renderAt('/', makeApi());

    expect(
      await screen.findByText(ru['go.pulseNotConnected']),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('overview-placeholder')).not.toBeInTheDocument();
  });
});
