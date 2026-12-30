import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import UiKitApp from './UiKitApp';

function renderKit(initialEntry: string) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <UiKitApp />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

describe('UiKitApp (dev-стенд)', () => {
  it('витрина компонентов открывается на /ui-kit', () => {
    renderKit('/ui-kit');
    expect(
      screen.getByRole('heading', { name: 'AppTrek UI Kit', level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Палитра/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Кнопки и иконки/ })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /Поля и элементы управления/ }),
    ).toBeInTheDocument();
  });

  it('демо-экран «Обзор проекта» рендерит проект', () => {
    renderKit('/ui-kit/overview');
    expect(screen.getAllByText('Обзор проекта').length).toBeGreaterThan(0);
    expect(screen.getByText('Миграция биллинга')).toBeInTheDocument();
  });

  it('демо-экран «Задачи проекта» содержит таблицу с aria-label', () => {
    renderKit('/ui-kit/tasks');
    expect(screen.getAllByText('Задачи проекта').length).toBeGreaterThan(0);
    const table = screen.getByRole('table');
    expect(table).toHaveAttribute('aria-label', 'Таблица задач проекта');
  });

  it('демо-экран «Чат» показывает коллективный, персональный и компактный режимы', () => {
    renderKit('/ui-kit/chat');
    expect(
      screen.getByRole('heading', { name: 'Коллективный режим', level: 2 }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Персональный режим', level: 2 }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Компактный режим', level: 2 }),
    ).toBeInTheDocument();
    const collective = screen.getByRole('region', { name: 'Коллективный чат (демо)' });
    const personal = screen.getByRole('region', { name: 'Персональный чат (демо)' });
    const compact = screen.getByRole('region', { name: 'Компактный чат (демо)' });
    expect(collective).toBeInTheDocument();
    expect(personal).toBeInTheDocument();
    expect(compact).toBeInTheDocument();
    expect(collective.querySelector('[data-testid="chat-fullscreen"]')).not.toBeNull();
    expect(compact.querySelector('[data-testid="chat-fullscreen"]')).toBeNull();
  });
});
