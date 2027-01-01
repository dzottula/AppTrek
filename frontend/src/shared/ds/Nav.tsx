import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../ui/cx';

export interface NavItemProps {
  icon?: ReactNode;
  label: ReactNode;
  active?: boolean;
  /** Внешняя или обычная ссылка (полная перезагрузка). */
  href?: string;
  /** Внутренний маршрут SPA: рендерится react-router Link без перезагрузки. */
  to?: string;
  onClick?: () => void;
  count?: ReactNode;
  className?: string;
  title?: string;
}

export function NavItem({
  icon,
  label,
  active,
  href,
  to,
  onClick,
  count,
  className,
  title,
}: NavItemProps) {
  const content = (
    <>
      {icon ? (
        <span className="ds-nav-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className="ds-nav-label">{label}</span>
      {count !== undefined ? <span className="ds-nav-count">{count}</span> : null}
    </>
  );
  const classes = cx('ds-nav-item', active && 'is-active', className);
  if (to) {
    return (
      <Link
        to={to}
        className={classes}
        aria-current={active ? 'page' : undefined}
        onClick={onClick}
        title={title}
      >
        {content}
      </Link>
    );
  }
  if (href) {
    return (
      <a
        href={href}
        className={classes}
        aria-current={active ? 'page' : undefined}
        onClick={onClick}
        title={title}
      >
        {content}
      </a>
    );
  }
  return (
    <button
      type="button"
      className={classes}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      title={title}
    >
      {content}
    </button>
  );
}

export interface NavSectionProps {
  title?: string;
  /** Действие в строке заголовка раздела (например, «создать»). */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function NavSection({ title, action, children, className }: NavSectionProps) {
  return (
    <div className={cx('ds-nav-section', className)}>
      {title || action ? (
        <div className="ds-nav-section-head">
          {title ? <p className="ds-nav-section-title">{title}</p> : null}
          {action ? <div className="ds-nav-section-action">{action}</div> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}
