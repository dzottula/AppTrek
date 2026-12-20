import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, makeProject } from '../test-utils';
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

describe('projects catalog', () => {
  it('separates active, favorite and archived projects', async () => {
    const user = userEvent.setup();
    const active = makeProject({ id: 'p1', name: 'Alpha' });
    const archived = makeProject({ id: 'p2', name: 'Old', archived: true, status: 'archived' });
    localStorage.setItem('apptrek.favProjects', JSON.stringify(['p1']));
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([active, archived]),
    });

    renderAt('/projects', client);

    const grid = (await screen.findByText('Alpha').then((node) => node.closest('.project-grid') as HTMLElement | null)) as
      | HTMLElement
      | null;
    expect(grid).not.toBeNull();
    expect(within(grid!).getByText('Alpha')).toBeInTheDocument();
    expect(within(grid!).queryByText('Old')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['projects.filterFav'] }));
    expect(screen.getByText('Alpha')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['projects.filterArchive'] }));
    expect(await screen.findByText('Old')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
  });

  it('shows honest empty states per filter', async () => {
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([]),
    });

    renderAt('/projects', client);

    expect(await screen.findByText(ru['projects.empty'])).toBeInTheDocument();
    expect(screen.getByText(ru['projects.emptyHint'])).toBeInTheDocument();
  });

  it('toggles the favorite star and persists it', async () => {
    const user = userEvent.setup();
    const active = makeProject({ id: 'p1', name: 'Alpha' });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([active]),
    });

    renderAt('/projects', client);

    const card = (await screen.findByText('Alpha')).closest('.project-card') as HTMLElement | null;
    expect(card).not.toBeNull();
    const star = within(card!).getByRole('button', {
      name: ru['shell.favoriteAdd'],
    });
    await user.click(star);
    expect(JSON.parse(localStorage.getItem('apptrek.favProjects') ?? '[]')).toEqual(['p1']);

    const favTab = screen.getByRole('tab', { name: ru['projects.filterFav'] });
    await user.click(favTab);
    expect(await screen.findByText('Alpha')).toBeInTheDocument();

    const removeStar = within(
      (await screen.findByText('Alpha')).closest('.project-card') as HTMLElement,
    ).getByRole('button', { name: ru['shell.favoriteRemove'] });
    await user.click(removeStar);
    expect(
      JSON.parse(localStorage.getItem('apptrek.favProjects') ?? '[]'),
    ).toEqual([]);
  });

  it('opens the project overview from the card', async () => {
    const active = makeProject({ id: 'p1', name: 'Alpha' });
    const client = makeApi({
      listProjects: vi.fn().mockResolvedValue([active]),
      getProject: vi.fn().mockResolvedValue(active),
      listTasks: vi.fn().mockResolvedValue([]),
      listProjectMembers: vi.fn().mockResolvedValue([]),
      listDocuments: vi.fn().mockResolvedValue([]),
    });

    renderAt('/projects', client);

    const link = await screen.findByRole('link', { name: ru['projects.open'] });
    expect(link.getAttribute('href')).toBe('/projects/p1/overview');
  });
});

describe('project creation', () => {
  it('creates from the name only and generates the slug automatically', async () => {
    const user = userEvent.setup();
    const created = makeProject({
      id: 'p9',
      name: 'Мой Проект №1',
      slug: 'moi-proekt-1',
    });
    const createProject = vi.fn().mockResolvedValue(created);
    const client = makeApi({
      createProject,
      getProject: vi.fn().mockResolvedValue(created),
      listTasks: vi.fn().mockResolvedValue([]),
      listProjectMembers: vi.fn().mockResolvedValue([]),
      listDocuments: vi.fn().mockResolvedValue([]),
    });

    renderAt('/projects', client);

    await user.click(
      await screen.findByRole('button', { name: ru['projects.new'] }),
    );

    await user.type(screen.getByLabelText(ru['projects.name']), 'Мой Проект №1');

    // The slug lives under the collapsible "Advanced" section.
    await user.click(screen.getByText(ru['projects.advanced']));
    const slug = screen.getByLabelText(ru['projects.slug']) as HTMLInputElement;
    expect(slug.value).toBe('moi-proekt-1');

    await user.click(
      screen.getByRole('button', { name: ru['projects.create'] }),
    );

    await waitFor(() =>
      expect(createProject).toHaveBeenCalledWith({
        name: 'Мой Проект №1',
        slug: 'moi-proekt-1',
        description: null,
      }),
    );
    // After success the user lands on the project overview.
    expect(await screen.findByText(ru['po.attentionTitle'])).toBeInTheDocument();
  });

  it('reports server errors honestly', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      createProject: vi
        .fn()
        .mockRejectedValue(new ApiError(409, 'slug_conflict', 'slug exists')),
    });

    renderAt('/projects', client);

    await user.click(
      await screen.findByRole('button', { name: ru['projects.new'] }),
    );
    await user.type(screen.getByLabelText(ru['projects.name']), 'Alpha');
    await user.click(
      screen.getByRole('button', { name: ru['projects.create'] }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.slug_conflict'],
    );
  });
});
