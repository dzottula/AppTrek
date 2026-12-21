import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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

describe('project picker (NAV-02)', () => {
  const p1 = makeProject({ id: 'p1', name: 'Альфа', description: 'Первый' });
  const p2 = makeProject({ id: 'p2', name: 'Бета', description: 'Второй' });
  const p3 = makeProject({ id: 'p3', name: 'Гамма', description: 'Третий' });
  const archived = makeProject({ id: 'p9', name: 'Архив', archived: true });

  function clientWith(overrides: Partial<ReturnType<typeof makeApi>> = {}) {
    return makeApi({
      listProjects: vi
        .fn()
        .mockResolvedValue([p1, p2, p3, archived]),
      getProject: vi.fn().mockResolvedValue(p1),
      listTasks: vi.fn().mockResolvedValue([]),
      ...overrides,
    });
  }

  it('opens with the search field focused and first in the dropdown', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', clientWith());

    const toggle = await screen.findByRole('button', {
      name: new RegExp(p1.name),
    });
    await user.click(toggle);

    const search = screen.getByLabelText(ru['shell.projectSearch']);
    expect(search).toHaveFocus();
  });

  it('filters projects by name', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', clientWith());

    await user.click(
      await screen.findByRole('button', { name: new RegExp(p1.name) }),
    );
    await user.type(
      screen.getByLabelText(ru['shell.projectSearch']),
      'Бета',
    );

    expect(screen.getByRole('button', { name: p2.name })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: p3.name }),
    ).not.toBeInTheDocument();
  });

  it('lists favorites first and persists the favorite toggle', async () => {
    const user = userEvent.setup();
    localStorage.setItem('apptrek.favProjects', JSON.stringify(['p3']));
    renderAt('/projects/p1/board', clientWith());

    await user.click(
      await screen.findByRole('button', { name: new RegExp(p1.name) }),
    );

    const sections = screen.getAllByText(ru['shell.favorites']);
    expect(sections.length).toBe(1);
    const pop = sections[0].closest('.projectpop');
    expect(pop).not.toBeNull();
    const popText = pop!.textContent ?? '';
    expect(popText.indexOf(p3.name)).toBeGreaterThan(-1);
    expect(popText.indexOf(p3.name)).toBeLessThan(popText.indexOf(p2.name));

    // Toggling the star persists in localStorage.
    const findRow = (name: string): HTMLElement | undefined =>
      Array.from(pop!.querySelectorAll<HTMLElement>('.project-option')).find(
        (row) => row.textContent?.includes(name),
      );
    const gammaRow = findRow(p3.name);
    expect(gammaRow).toBeDefined();
    await user.click(
      within(gammaRow!).getByRole('button', {
        name: ru['shell.favoriteRemove'],
      }),
    );
    expect(localStorage.getItem('apptrek.favProjects')).not.toContain('p3');
    // Re-query: the toggle re-renders the row.
    const gammaRowAfter = findRow(p3.name);
    expect(gammaRowAfter).toBeDefined();
    await user.click(
      within(gammaRowAfter!).getByRole('button', {
        name: ru['shell.favoriteAdd'],
      }),
    );
    expect(localStorage.getItem('apptrek.favProjects')).toContain('p3');
  });

  it('keeps the current section when switching projects from the board', async () => {
    const user = userEvent.setup();
    const getProject = vi
      .fn()
      .mockImplementation((id: string) =>
        Promise.resolve(makeProject({ id, name: id === 'p2' ? 'Бета' : 'Альфа' })),
      );
    renderAt('/projects/p1/board', clientWith({ getProject }));

    await user.click(
      await screen.findByRole('button', { name: new RegExp(p1.name) }),
    );
    await user.click(screen.getByRole('button', { name: p2.name }));

    await waitFor(() => expect(getProject).toHaveBeenCalledWith('p2'));
    expect(
      screen.getAllByRole('button', { name: new RegExp(p2.name) }).length,
    ).toBeGreaterThan(0);
    // The board section is still active (board heading rendered again).
    expect(await screen.findByTestId('board')).toBeInTheDocument();
  });

  it('keeps the discussions section when switching projects', async () => {
    const user = userEvent.setup();
    const listDiscussions = vi.fn().mockResolvedValue([]);
    renderAt(
      '/projects/p1/discussions',
      clientWith({ listDiscussions }),
    );

    await user.click(
      await screen.findByRole('button', { name: new RegExp(p1.name) }),
    );
    await user.click(screen.getByRole('button', { name: p2.name }));

    await waitFor(() =>
      expect(listDiscussions).toHaveBeenCalledWith('p2'),
    );
  });

  it('does not list archived projects', async () => {
    const user = userEvent.setup();
    renderAt('/projects/p1/board', clientWith());

    await user.click(
      await screen.findByRole('button', { name: new RegExp(p1.name) }),
    );

    expect(
      screen.queryByRole('button', { name: archived.name }),
    ).not.toBeInTheDocument();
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
  it('skills and knowledge explain honestly that the server API is not connected', async () => {
    const { unmount } = renderAt('/skills', makeApi());

    const skills = await screen.findByTestId('skills-unavailable');
    expect(skills).toHaveTextContent(ru['skills.apiMissing']);
    expect(skills).toHaveTextContent(ru['skills.emptyNote']);
    unmount();

    renderAt('/knowledge', makeApi());

    const knowledge = await screen.findByTestId('knowledge-unavailable');
    expect(knowledge).toHaveTextContent(ru['kn.apiMissing']);
    expect(knowledge).toHaveTextContent(ru['kn.emptyNote']);
  });

  it('the global overview shows the honest pulse state and no fake events', async () => {
    renderAt('/', makeApi());

    expect(
      await screen.findByText(ru['go.pulseNotConnected']),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('overview-placeholder')).not.toBeInTheDocument();
  });
});
