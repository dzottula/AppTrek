import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { I18nProvider } from '../i18n';
import { ru } from '../i18n/ru';
import { makeProject } from '../test-utils';
import { ProjectPicker } from './ProjectPicker';

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}</div>;
}

function renderPicker() {
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={['/projects/p1/knowledge']}>
        <ProjectPicker
          projects={[
            makeProject({ id: 'p1', name: 'Альфа' }),
            makeProject({ id: 'p2', name: 'Бета' }),
          ]}
          currentProjectId="p1"
        />
        <Routes>
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

describe('ProjectPicker', () => {
  it('switches the project and keeps the current section', async () => {
    renderPicker();
    const user = userEvent.setup();
    await user.click(
      screen.getByRole('button', { name: ru['shell.switchProject'] }),
    );
    await user.click(await screen.findByRole('button', { name: 'Бета' }));
    expect(screen.getByTestId('location-probe')).toHaveTextContent(
      '/projects/p2/knowledge',
    );
  });

  it('does not switch the project when a subscriber cancels apptrek:before-navigate', async () => {
    renderPicker();
    const user = userEvent.setup();
    await user.click(
      screen.getByRole('button', { name: ru['shell.switchProject'] }),
    );
    const seen: string[] = [];
    const canceller = (event: Event) => {
      seen.push((event as CustomEvent<{ to: string }>).detail.to);
      event.preventDefault();
    };
    window.addEventListener('apptrek:before-navigate', canceller);
    try {
      await user.click(await screen.findByRole('button', { name: 'Бета' }));
      // The event carries the pending target, but the switch is canceled and
      // the popup stays open.
      expect(seen).toEqual(['/projects/p2/knowledge']);
      expect(screen.getByTestId('location-probe')).toHaveTextContent(
        '/projects/p1/knowledge',
      );
      expect(screen.getByRole('button', { name: 'Бета' })).toBeInTheDocument();
      expect(
        screen.getByRole('dialog', { name: ru['shell.switchProject'] }),
      ).toBeInTheDocument();

      // Without a canceling subscriber the same click switches as before.
      window.removeEventListener('apptrek:before-navigate', canceller);
      await user.click(screen.getByRole('button', { name: 'Бета' }));
      expect(screen.getByTestId('location-probe')).toHaveTextContent(
        '/projects/p2/knowledge',
      );
    } finally {
      window.removeEventListener('apptrek:before-navigate', canceller);
    }
  });
});
