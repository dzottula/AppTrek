import { useState, type MouseEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Avatar, IconButton, NavItem, NavSection, SearchInput, Tag } from '../shared/ds';
import { BrandLogo } from '../shared/ui';
import {
  IconBell,
  IconOverview,
  IconProjects,
  IconSettings,
  IconStatistics,
  IconTasks,
  IconTeam,
  IconTheme,
} from '../shared/ui/icons';
import { useTheme } from '../theme/ThemeProvider';

export type DemoActive = 'overview' | 'tasks' | 'team' | 'settings' | 'panel';

interface DemoShellProps {
  active: DemoActive;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}

const DEMO_USER = {
  name: 'Дмитрий Орлов',
  portrait: '/portraits/p06.webp',
};

export function DemoShell({ active, title, actions, children }: DemoShellProps) {
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();
  const [query, setQuery] = useState('');

  // Ссылки сайдбара ведут на демо-маршруты как SPA-переходы; «#» не прыгает.
  const handleNavClick = (event: MouseEvent<HTMLElement>) => {
    const anchor = (event.target as HTMLElement).closest('a');
    if (!anchor) {
      return;
    }
    const href = anchor.getAttribute('href');
    if (href === '#') {
      event.preventDefault();
      return;
    }
    if (href && href.startsWith('/ui-kit')) {
      event.preventDefault();
      navigate(href);
    }
  };

  return (
    <div className="kit-demo">
      <aside className="kit-demo-sidebar">
        <div className="kit-demo-brand">
          <BrandLogo variant="horizontal" />
        </div>
        <nav
          className="kit-demo-nav"
          aria-label="Навигация демо-проекта"
          onClick={handleNavClick}
        >
          <NavSection title="Проект">
            <NavItem
              icon={<IconOverview size={16} />}
              label="Обзор проекта"
              href="/ui-kit/overview"
              active={active === 'overview'}
            />
            <NavItem
              icon={<IconTasks size={16} />}
              label="Задачи"
              href="/ui-kit/tasks"
              active={active === 'tasks'}
              count="8"
            />
            <NavItem
              icon={<IconTeam size={16} />}
              label="Команда"
              href="/ui-kit/team"
              active={active === 'team'}
            />
            <NavItem
              icon={<IconSettings size={16} />}
              label="Настройки"
              href="/ui-kit/settings"
              active={active === 'settings'}
            />
          </NavSection>
          <NavSection title="Общее">
            <NavItem icon={<IconProjects size={16} />} label="Проекты" href="#" />
            <NavItem icon={<IconStatistics size={16} />} label="Статистика" />
          </NavSection>
        </nav>
        <div className="kit-demo-profile">
          <Avatar name={DEMO_USER.name} size={30} portrait={DEMO_USER.portrait} />
          <span className="kit-demo-profile-name">{DEMO_USER.name}</span>
          <Tag>Админ</Tag>
        </div>
      </aside>
      <div className="kit-demo-main">
        <header className="kit-demo-topbar">
          <span className="kit-demo-topbar-title">{title}</span>
          <div className="kit-demo-topbar-controls">
            <SearchInput
              ariaLabel="Поиск по проекту"
              value={query}
              onChange={setQuery}
              placeholder="Поиск по проекту"
              className="kit-demo-topbar-search"
            />
            {actions ? <div className="kit-demo-actions">{actions}</div> : null}
            <IconButton label="Уведомления">
              <IconBell size={16} />
            </IconButton>
            <IconButton label="Переключить тему" onClick={toggleTheme}>
              <IconTheme size={16} />
            </IconButton>
            <Avatar name={DEMO_USER.name} size={30} portrait={DEMO_USER.portrait} />
          </div>
        </header>
        <div className="kit-demo-content">{children}</div>
      </div>
    </div>
  );
}
