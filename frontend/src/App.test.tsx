import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from './App';
import { I18nProvider } from './i18n';
import { ThemeProvider } from './theme/ThemeProvider';
import { ru } from './i18n/ru';
import { makeApi } from './test-utils';

function renderApp(initialEntry = '/') {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <App client={makeApi()} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

describe('app shell', () => {
  it('changes the overview greeting when switching language', async () => {
    const user = userEvent.setup();
    renderApp();

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        ru['go.greeting'],
      ),
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Owner',
    );

    await user.click(
      screen.getByRole('button', { name: ru['topbar.languageToggle'] }),
    );

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Hello',
    );
  });

  it('starts in Observatory (dark) and toggles the data-theme attribute', async () => {
    const user = userEvent.setup();
    renderApp();

    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute('data-theme', 'dark'),
    );

    await user.click(
      screen.getByRole('button', { name: ru['topbar.themeToggle'] }),
    );

    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute('data-theme', 'light'),
    );
  });

  it('keeps a previously chosen theme over the Observatory default', async () => {
    localStorage.setItem('apptrek.theme', 'light');
    renderApp('/projects');

    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute('data-theme', 'light'),
    );
  });

  it('shows the sidebar order: overview, my work, projects', async () => {
    renderApp('/projects');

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

  it('redirects the legacy /board path to the projects catalog', async () => {
    renderApp('/board');

    expect(
      await screen.findByRole('heading', { name: ru['projects.title'] }),
    ).toBeInTheDocument();
  });
});
