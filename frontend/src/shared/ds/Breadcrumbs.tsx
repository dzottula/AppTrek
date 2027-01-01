import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../ui/cx';

export interface BreadcrumbItem {
  label: ReactNode;
  /** Внутренний маршрут SPA для некорневого уровня. */
  to?: string;
  href?: string;
}

export interface BreadcrumbsProps {
  items: BreadcrumbItem[];
  ariaLabel: string;
  className?: string;
}

/**
 * Хлебные крошки оболочки: семантика <nav> + <ol>, последний уровень —
 * текущая страница (aria-current="page"). Промежуточные уровни со ссылкой
 * кликабельны; длинные названия обрезаются многоточием без переноса.
 */
export function Breadcrumbs({ items, ariaLabel, className }: BreadcrumbsProps) {
  if (items.length === 0) {
    return null;
  }
  return (
    <nav aria-label={ariaLabel} className={cx('ds-breadcrumbs', className)}>
      <ol className="ds-breadcrumbs-list">
        {items.map((item, index) => {
          const current = index === items.length - 1;
          let content: ReactNode;
          if (current) {
            content = (
              <span className="ds-breadcrumb-current" aria-current="page">
                {item.label}
              </span>
            );
          } else if (item.to) {
            content = (
              <Link className="ds-breadcrumb-link" to={item.to}>
                {item.label}
              </Link>
            );
          } else if (item.href) {
            content = (
              <a className="ds-breadcrumb-link" href={item.href}>
                {item.label}
              </a>
            );
          } else {
            content = <span className="ds-breadcrumb-text">{item.label}</span>;
          }
          return (
            <li key={index} className="ds-breadcrumb">
              {content}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
