import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Avatar } from './Avatar';
import { Alert, Card, Metric } from './Card';
import { Checkbox } from './Checkbox';
import { NavItem, NavSection } from './Nav';
import { StatusBadge, Tag } from './Badge';
import { ErrorState, EmptyState, LoadingState } from './States';
import { Switch } from './Switch';

describe('StatusBadge', () => {
  it('renders tone class, dot and text', () => {
    render(<StatusBadge tone="success">Онлайн</StatusBadge>);
    const badge = screen.getByText('Онлайн');
    expect(badge).toHaveClass('ds-status', 'ds-status--success');
    expect(badge.querySelector('.ds-status-dot')).toBeInTheDocument();
  });

  it('renders without the dot on demand', () => {
    render(<StatusBadge tone="danger" dot={false}>
      Сбой
    </StatusBadge>);
    expect(screen.getByText('Сбой').querySelector('.ds-status-dot')).toBeNull();
  });

  it('renders every tone class', () => {
    render(
      <>
        <StatusBadge tone="warning">w</StatusBadge>
        <StatusBadge tone="info">i</StatusBadge>
        <StatusBadge tone="neutral">n</StatusBadge>
        <StatusBadge tone="accent">a</StatusBadge>
      </>,
    );
    expect(screen.getByText('w')).toHaveClass('ds-status--warning');
    expect(screen.getByText('i')).toHaveClass('ds-status--info');
    expect(screen.getByText('n')).toHaveClass('ds-status--neutral');
    expect(screen.getByText('a')).toHaveClass('ds-status--accent');
  });
});

describe('Tag', () => {
  it('renders a neutral tag', () => {
    render(<Tag>метка</Tag>);
    expect(screen.getByText('метка')).toHaveClass('ds-tag');
  });
});

describe('Checkbox', () => {
  it('toggles through the visible label', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Checkbox
        label="Получать уведомления"
        description="Раз в сутки"
        checked={false}
        onChange={onChange}
      />,
    );
    const checkbox = screen.getByRole('checkbox');
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAttribute(
      'aria-describedby',
      expect.stringContaining('-desc'),
    );
    await user.click(screen.getByText('Получать уведомления'));
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('Switch', () => {
  it('renders switch semantics and toggles', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Switch
        label="Тёмная тема"
        checked={false}
        onChange={onChange}
      />,
    );
    const sw = screen.getByRole('switch');
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(sw).toHaveAttribute(
      'aria-labelledby',
      expect.stringContaining('-label'),
    );
    await user.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('reflects checked state', () => {
    render(<Switch label="Вкл" checked onChange={vi.fn()} />);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('NavItem', () => {
  it('marks the active item with aria-current', () => {
    render(
      <nav aria-label="Разделы">
        <NavItem label="Обзор" href="/overview" active />
        <NavItem label="Задачи" href="/tasks" count={3} />
      </nav>,
    );
    const active = screen.getByRole('link', { name: 'Обзор' });
    expect(active).toHaveAttribute('aria-current', 'page');
    expect(active).toHaveClass('is-active');
    const inactive = screen.getByRole('link', { name: /Задачи/ });
    expect(inactive).not.toHaveAttribute('aria-current');
    expect(screen.getByText('3')).toHaveClass('ds-nav-count');
  });

  it('renders a button when href is not given', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<NavItem label="Лог" onClick={onClick} />);
    await user.click(screen.getByRole('button', { name: 'Лог' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders an SPA link with aria-current for the internal route', () => {
    render(
      <MemoryRouter>
        <NavItem to="/projects/p1" label="Альфа" active title="Альфа" />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'Альфа' });
    expect(link).toHaveAttribute('href', '/projects/p1');
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(link).toHaveAttribute('title', 'Альфа');
    expect(link).toHaveClass('ds-nav-item', 'is-active');
  });
});

describe('NavSection', () => {
  it('renders an optional title and header action', () => {
    render(
      <NavSection title="Проекты" action={<button type="button">Создать</button>}>
        <NavItem label="Alpha" />
      </NavSection>,
    );
    expect(screen.getByText('Проекты')).toHaveClass('ds-nav-section-title');
    expect(
      screen.getByRole('button', { name: 'Создать' }).closest('.ds-nav-section-action'),
    ).not.toBeNull();
  });
});

describe('Avatar', () => {
  it('renders a monogram without a portrait', () => {
    render(<Avatar name="Анна Смирнова" size={30} />);
    const avatar = screen.getByRole('img', { name: 'Анна Смирнова' });
    expect(avatar).toHaveClass('ds-avatar', 'ds-avatar--30');
    expect(screen.getByText('АС')).toBeInTheDocument();
    expect(avatar.querySelector('img')).toBeNull();
  });

  it('renders the portrait image for a local url', () => {
    render(<Avatar name="Борис" portrait="/portraits/boris.svg" size={48} />);
    const avatar = screen.getByRole('img', { name: 'Борис' });
    expect(avatar.querySelector('img')).toHaveAttribute(
      'src',
      '/portraits/boris.svg',
    );
  });

  it('ignores external portrait urls', () => {
    render(<Avatar name="Борис" portrait="https://example.test/a.png" />);
    expect(screen.getByRole('img', { name: 'Борис' }).querySelector('img')).toBeNull();
  });

  it('falls back to the monogram when the image fails', () => {
    render(<Avatar name="Вера" portrait="/missing.svg" />);
    fireEvent.error(document.querySelector('img[alt=""]')!);
    expect(screen.getByText('В')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('marks the presence status', () => {
    render(<Avatar name="Глеб" status="online" />);
    expect(screen.getByTitle('В сети')).toHaveClass('ds-avatar-status--online');
  });
});

describe('Card', () => {
  it('renders title, subtitle, body and footer', () => {
    render(
      <Card
        title="Проект Alpha"
        subtitle="12 задач"
        actions={<button type="button">Изменить</button>}
        footer={<span>Обновлено сегодня</span>}
      >
        <p>Содержимое</p>
      </Card>,
    );
    expect(screen.getByRole('heading', { name: 'Проект Alpha' })).toHaveClass(
      'ds-card-title',
    );
    expect(screen.getByText('12 задач')).toHaveClass('ds-card-subtitle');
    expect(screen.getByRole('button', { name: 'Изменить' })).toBeInTheDocument();
    expect(screen.getByText('Содержимое')).toBeInTheDocument();
    expect(screen.getByText('Обновлено сегодня')).toBeInTheDocument();
  });
});

describe('Metric', () => {
  it('renders label, value and hint with tone', () => {
    render(
      <Metric label="Токены за месяц" value="1 250" hint="+12%" tone="accent" />,
    );
    expect(screen.getByText('Токены за месяц')).toHaveClass('ds-metric-label');
    expect(screen.getByText('1 250')).toHaveClass('ds-metric-value');
    expect(screen.getByText('1 250').closest('.ds-metric')).toHaveClass(
      'ds-metric--accent',
    );
    expect(screen.getByText('+12%')).toHaveClass('ds-metric-hint');
  });
});

describe('Alert', () => {
  it('renders info alert with status role', () => {
    render(
      <Alert tone="info" title="Плановые работы">
        Обновление в 22:00
      </Alert>,
    );
    expect(screen.getByRole('status')).toHaveClass('ds-alert--info');
    expect(screen.getByText('Плановые работы')).toBeInTheDocument();
  });

  it('renders warning alert with alert role', () => {
    render(<Alert tone="warning">Лимит почти исчерпан</Alert>);
    expect(screen.getByRole('alert')).toHaveClass('ds-alert--warning');
  });

  it('renders danger and success variants', () => {
    render(
      <>
        <Alert tone="danger">Ошибка</Alert>
        <Alert tone="success">Готово</Alert>
      </>,
    );
    expect(screen.getByRole('alert')).toHaveClass('ds-alert--danger');
    expect(screen.getByRole('status')).toHaveClass('ds-alert--success');
  });
});

describe('States', () => {
  it('renders the empty state with action', () => {
    render(
      <EmptyState
        title="Пока ничего нет"
        description="Создайте первый проект"
        action={<button type="button">Создать</button>}
      />,
    );
    expect(screen.getByText('Пока ничего нет')).toHaveClass('ds-state-title');
    expect(screen.getByRole('button', { name: 'Создать' })).toBeInTheDocument();
  });

  it('renders the loading state as status', () => {
    render(<LoadingState label="Загрузка задач" />);
    expect(screen.getByRole('status')).toHaveTextContent('Загрузка задач');
    expect(document.querySelector('.ds-spinner--lg')).not.toBeNull();
  });

  it('renders the error state as alert', () => {
    render(
      <ErrorState description="Сервер недоступен" action={<button type="button">Повторить</button>} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Сервер недоступен');
  });
});

describe('Checkbox and Switch as controlled components', () => {
  it('Checkbox and Switch work as controlled components', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [checked, setChecked] = useState(false);
      return (
        <>
          <Checkbox
            label="Флаг"
            checked={checked}
            onChange={setChecked}
          />
          <Switch label="Переключатель" checked={checked} onChange={setChecked} />
          <output>{checked ? 'вкл' : 'выкл'}</output>
        </>
      );
    }
    render(<Harness />);
    expect(screen.getByText('выкл')).toBeInTheDocument();
    await user.click(screen.getByRole('switch'));
    expect(screen.getByText('вкл')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox'));
    expect(screen.getByText('выкл')).toBeInTheDocument();
  });
});
