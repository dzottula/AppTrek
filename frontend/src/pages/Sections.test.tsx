import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { makeApi, testMe } from '../test-utils';

function renderAt(path: string) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <App client={makeApi({ getMe: vi.fn().mockResolvedValue(testMe) })} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

describe('skills page', () => {
  it('shows the honest state without fake entries or actions', async () => {
    renderAt('/skills');

    const card = await screen.findByTestId('skills-unavailable');
    expect(
      await screen.findByRole('heading', { name: ru['skills.title'], level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['skills.apiMissing'])).toBeInTheDocument();
    expect(screen.getByText(ru['skills.pendingList'])).toBeInTheDocument();
    expect(screen.getByText(ru['skills.emptyNote'])).toBeInTheDocument();
    // Никаких фиктивных записей, таблиц и кнопок-обманок в карточке раздела.
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('knowledge page', () => {
  it('shows the honest state without fake entries or actions', async () => {
    renderAt('/knowledge');

    const card = await screen.findByTestId('knowledge-unavailable');
    expect(
      await screen.findByRole('heading', { name: ru['kn.title'], level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['kn.apiMissing'])).toBeInTheDocument();
    expect(screen.getByText(ru['kn.pendingList'])).toBeInTheDocument();
    expect(screen.getByText(ru['kn.emptyNote'])).toBeInTheDocument();
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
  });
});
