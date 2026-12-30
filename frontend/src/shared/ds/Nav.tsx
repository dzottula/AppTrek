import type { ReactNode } from 'react';
import { cx } from '../ui/cx';

export interface NavItemProps {
  icon?: ReactNode;
  label: ReactNode;
  active?: boolean;
  href?: string;
  onClick?: () => void;
  count?: ReactNode;
  className?: string;
}

export function NavItem({
  icon,
  label,
  active,
  href,
  onClick,
  count,
  className,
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
  if (href) {
    return (
      <a href={href} className={classes} aria-current={active ? 'page' : undefined} onClick={onClick}>
        {content}
      </a>
    );
  }
  return (
    <button type="button" className={classes} aria-current={active ? 'page' : undefined} onClick={onClick}>
      {content}
    </button>
  );
}

export interface NavSectionProps {
  title?: string;
  children: ReactNode;
  className?: string;
}

export function NavSection({ title, children, className }: NavSectionProps) {
  return (
    <div className={cx('ds-nav-section', className)}>
      {title ? <p className="ds-nav-section-title">{title}</p> : null}
      {children}
    </div>
  );
}
