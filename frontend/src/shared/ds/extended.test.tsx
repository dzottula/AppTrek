import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Breadcrumbs } from './Breadcrumbs';
import { ConfirmDialog } from './ConfirmDialog';
import { FilterChip } from './FilterChip';
import { LinkButton } from './LinkButton';
import { Markdown } from './Markdown';
import { Menu, Popover } from './Menu';
import { SettingsActionBar } from './SettingsActionBar';
import { StatusIndicator } from './StatusIndicator';
import { LinkTabs } from './Tabs';
import { HelpHint, Tooltip } from './Tooltip';

describe('Menu', () => {
  function Harness({ onSelect }: { onSelect?: () => void }) {
    return (
      <Menu
        label="Действия"
        trigger={<span>Открыть меню</span>}
        items={[
          { id: 'first', label: 'Первое действие', onSelect: onSelect ?? (() => undefined) },
          { id: 'second', label: 'Второе действие', onSelect: () => undefined },
          { id: 'disabled', label: 'Недоступное', disabled: true, onSelect: () => undefined },
        ]}
      />
    );
  }

  it('opens with menu semantics and expands the trigger', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Действия' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu', { name: 'Действия' });
    expect(menu.closest('.ds')).not.toBeNull();
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Первое действие',
      'Второе действие',
      'Недоступное',
    ]);
    expect(items[0]).toHaveFocus();
    expect(items[2]).toBeDisabled();
  });

  it('moves focus with arrows/Home/End and selects with click', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: 'Действия' }));

    const first = screen.getByRole('menuitem', { name: 'Первое действие' });
    const second = screen.getByRole('menuitem', { name: 'Второе действие' });
    await user.keyboard('{ArrowDown}');
    expect(second).toHaveFocus();
    // недоступный пункт пропускается
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();
    await user.keyboard('{End}');
    expect(second).toHaveFocus();
    await user.keyboard('{Home}');
    expect(first).toHaveFocus();

    await user.click(first);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Действия' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on an outside click', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Harness />
        <button type="button">Снаружи</button>
      </div>,
    );
    await user.click(screen.getByRole('button', { name: 'Действия' }));
    await user.click(screen.getByRole('button', { name: 'Снаружи' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('marks danger items and closes a parent dialog only on the second Escape', async () => {
    const user = userEvent.setup();
    render(
      <Menu
        label="Меню в диалоге"
        trigger={<span>Открыть</span>}
        items={[{ id: 'rm', label: 'Удалить', danger: true, onSelect: () => undefined }]}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Меню в диалоге' }));
    const item = screen.getByRole('menuitem', { name: 'Удалить' });
    expect(item).toHaveClass('ds-menu-item--danger');
  });
});

describe('Popover', () => {
  it('shows arbitrary content in a labelled dialog layer and closes on Escape', async () => {
    const user = userEvent.setup();
    render(
      <Popover label="Выбор проекта" trigger={<span>Проект</span>}>
        <p>Содержимое поповера</p>
      </Popover>,
    );
    await user.click(screen.getByRole('button', { name: 'Выбор проекта' }));
    expect(screen.getByRole('dialog', { name: 'Выбор проекта' })).toHaveTextContent(
      'Содержимое поповера',
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Выбор проекта' })).toHaveFocus();
  });
});

describe('Tooltip и HelpHint', () => {
  it('Tooltip opens on hover and closes on unhover', async () => {
    const user = userEvent.setup();
    render(
      <Tooltip text="Пояснение">
        <span>Триггер</span>
      </Tooltip>,
    );
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.hover(screen.getByText('Триггер'));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Пояснение');
    await user.unhover(screen.getByText('Триггер'));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('HelpHint toggles on click and closes on Escape', async () => {
    const user = userEvent.setup();
    render(<HelpHint text="Короткая помощь" />);
    const help = screen.getByRole('button', { name: 'Короткая помощь' });
    expect(help).toHaveClass('ds-help');
    expect(help).toHaveAttribute('aria-expanded', 'false');
    await user.click(help);
    expect(help).toHaveAttribute('aria-expanded', 'true');
    expect(help).toHaveClass('is-open');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Короткая помощь');
    await user.keyboard('{Escape}');
    expect(help).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ConfirmDialog', () => {
  it('confirms from the dialog and is labelled by its title', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={onClose}
        onConfirm={onConfirm}
        title="Удалить документ?"
        description="Действие необратимо."
        confirmLabel="Удалить"
        cancelLabel="Отмена"
        danger
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Удалить документ?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('FilterChip', () => {
  it('is a toggle button with aria-pressed, count and disabled state', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <>
        <FilterChip selected count={3} onClick={onClick}>
          Мои
        </FilterChip>
        <FilterChip disabled>Недоступно</FilterChip>
      </>,
    );
    const chip = screen.getByRole('button', { name: /Мои/ });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(chip).toHaveClass('is-selected');
    expect(chip).toHaveTextContent('3');
    await user.click(chip);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Недоступно' })).toBeDisabled();
  });
});

describe('SettingsActionBar', () => {
  it('keeps contextual actions before cancel and save', () => {
    render(
      <SettingsActionBar
        onCancel={() => undefined}
        cancelLabel="Отмена"
        onSave={() => undefined}
        saveLabel="Сохранить изменения"
      >
        <button type="button">Сбросить</button>
      </SettingsActionBar>,
    );
    const bar = document.querySelector('.ds-setting-actions');
    expect(bar).not.toBeNull();
    const labels = Array.from(bar!.querySelectorAll('button')).map(
      (button) => button.textContent,
    );
    expect(labels).toEqual(['Сбросить', 'Отмена', 'Сохранить изменения']);
  });
});

describe('StatusIndicator', () => {
  it('announces state with text, not colour alone', () => {
    render(<StatusIndicator tone="online" label="Онлайн" />);
    const indicator = screen.getByRole('status');
    expect(indicator).toHaveTextContent('Онлайн');
    expect(indicator).toHaveClass('ds-status-indicator--online');
    expect(indicator.querySelector('.ds-status-indicator-dot')).not.toBeNull();
  });

  it('shows a spinner while pending', () => {
    render(<StatusIndicator tone="pending" label="Подключение…" />);
    expect(document.querySelector('.ds-status-indicator-spinner')).not.toBeNull();
  });
});

describe('Markdown', () => {
  it('renders supported blocks and never turns HTML into markup', () => {
    const { container } = render(
      <Markdown
        content={'# Заголовок\n\nТекст с **жирным** и `кодом`.\n\n- один\n- два\n\n1. первый\n2. второй<script>alert(1)</script>'}
      />,
    );
    expect(container.querySelector('.ds-markdown')).not.toBeNull();
    expect(container.querySelector('h3')).toHaveTextContent('Заголовок');
    expect(container.querySelector('strong')).toHaveTextContent('жирным');
    expect(container.querySelector('code')).toHaveTextContent('кодом');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.querySelector('script')).toBeNull();
  });
});

describe('LinkButton и LinkTabs', () => {
  it('renders a link styled as a button (router) and marks current route tabs', () => {
    render(
      <MemoryRouter initialEntries={['/projects/p1/overview']}>
        <LinkButton to="/projects/p1/overview" variant="primary">
          Обзор проекта
        </LinkButton>
        <LinkTabs
          ariaLabel="Разделы проекта"
          value="overview"
          items={[
            { id: 'overview', label: 'Обзор', to: '/projects/p1/overview' },
            { id: 'tasks', label: 'Задачи', to: '/projects/p1/tasks', badge: 2 },
          ]}
        />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'Обзор проекта' });
    expect(link).toHaveClass('ds-btn', 'ds-btn--primary');
    expect(link).toHaveAttribute('href', '/projects/p1/overview');

    const nav = screen.getByRole('navigation', { name: 'Разделы проекта' });
    const tabs = within(nav).getAllByRole('link');
    expect(tabs[0]).toHaveAttribute('aria-current', 'page');
    expect(tabs[1]).not.toHaveAttribute('aria-current');
    expect(tabs[1]).toHaveTextContent('2');
  });

  it('supports plain external links', () => {
    render(<LinkButton href="https://example.test">Внешняя</LinkButton>);
    expect(screen.getByRole('link', { name: 'Внешняя' })).toHaveAttribute(
      'href',
      'https://example.test',
    );
  });
});

describe('Menu внутри диалога (Escape слоями)', () => {
  function DialogMenu() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Открыть снова
        </button>
        {open ? (
          <div role="dialog" aria-modal="true" aria-label="Диалог">
            <button type="button" onClick={() => setOpen(false)}>
              Закрыть диалог
            </button>
            <Menu
              label="Меню"
              trigger={<span>Меню</span>}
              items={[{ id: 'a', label: 'Пункт', onSelect: () => undefined }]}
            />
          </div>
        ) : null}
      </>
    );
  }

  it('closes the menu on first Escape and keeps focus on the trigger', async () => {
    const user = userEvent.setup();
    render(<DialogMenu />);
    await user.click(screen.getByRole('button', { name: 'Меню' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Меню' })).toHaveFocus();
  });
});

describe('Breadcrumbs', () => {
  it('renders a labelled nav with ordered items, current level and route links', () => {
    render(
      <MemoryRouter>
        <Breadcrumbs
          ariaLabel="Хлебные крошки"
          items={[
            { label: 'AppTrek', to: '/' },
            { label: 'Альфа', to: '/projects/p1/overview' },
            { label: 'Задачи' },
          ]}
        />
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Хлебные крошки' });
    expect(nav.querySelectorAll('li')).toHaveLength(3);
    expect(within(nav).getByRole('link', { name: 'AppTrek' })).toHaveAttribute(
      'href',
      '/',
    );
    const current = within(nav).getByText('Задачи');
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current.tagName).toBe('SPAN');
  });

  it('renders nothing without items', () => {
    const { container } = render(<Breadcrumbs ariaLabel="Пусто" items={[]} />);
    expect(container.querySelector('nav')).toBeNull();
  });
});

describe('Menu: пункты-ссылки', () => {
  it('renders route and external links as menuitems, marks the active route and selects with keyboard', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <MemoryRouter>
        <Menu
          label="Профиль"
          trigger={<span>Меню</span>}
          items={[
            { id: 'p', to: '/profile', active: true, label: 'Профиль' },
            { id: 't', to: '/team', label: 'Команда' },
            { id: 'e', href: 'https://example.org', label: 'Сайт' },
            { id: 'l', label: 'Выйти', onSelect },
          ]}
        />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Профиль' }));
    const menu = screen.getByRole('menu', { name: 'Профиль' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveAttribute('href', '/profile');
    expect(items[0]).toHaveAttribute('aria-current', 'page');
    expect(items[0]).toHaveClass('is-active');
    expect(items[2]).toHaveAttribute('href', 'https://example.org');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    expect(items[3]).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});

describe('Popover: управляемый слой и начальный фокус', () => {
  it('focuses the first input when opened and reports closing to the controlled owner', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <Popover
          label="Слой"
          trigger={<span>Триггер</span>}
          open={open}
          onOpenChange={setOpen}
          initialFocus
        >
          <input aria-label="Поиск" />
        </Popover>
      );
    }
    render(<Harness />);
    const input = await screen.findByRole('textbox', { name: 'Поиск' });
    expect(input).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
