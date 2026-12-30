import { NavLink, Outlet } from 'react-router-dom';
import { IconButton, Tag } from '../shared/ds';
import { BrandLogo } from '../shared/ui';
import { IconTheme } from '../shared/ui/icons';
import { useTheme } from '../theme/ThemeProvider';

const KIT_NAV = [
  { to: '/ui-kit', label: 'Компоненты', end: true },
  { to: '/ui-kit/overview', label: 'Обзор проекта', end: false },
  { to: '/ui-kit/tasks', label: 'Задачи', end: false },
  { to: '/ui-kit/team', label: 'Команда', end: false },
  { to: '/ui-kit/settings', label: 'Настройки', end: false },
  { to: '/ui-kit/panel', label: 'Контекстная панель', end: false },
  { to: '/ui-kit/chat', label: 'Чат', end: false },
];

export function KitLayout() {
  const { toggleTheme } = useTheme();

  return (
    <>
      <header className="ds-kit-header">
        <div className="ds-kit-brand">
          <BrandLogo variant="horizontal" />
          <span className="ds-kit-brand-label">UI Kit</span>
          <Tag>dev</Tag>
        </div>
        <nav className="ds-kit-nav" aria-label="Разделы стенда">
          {KIT_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className="ds-kit-nav-link"
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="ds-kit-header-controls">
          <IconButton label="Переключить тему" onClick={toggleTheme}>
            <IconTheme size={16} />
          </IconButton>
        </div>
      </header>
      <main className="ds-kit-main">
        <Outlet />
      </main>
    </>
  );
}
