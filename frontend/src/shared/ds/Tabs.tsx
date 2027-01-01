import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../ui/cx';

export interface TabsItem {
  id: string;
  label: ReactNode;
  badge?: ReactNode;
}

export interface TabsProps {
  items: TabsItem[];
  value: string;
  onChange: (id: string) => void;
  variant?: 'pills' | 'underline';
  ariaLabel: string;
  children?: ReactNode;
  className?: string;
  /**
   * Рендерить панель вкладок с содержимым (по умолчанию). `false` — только
   * список вкладок, содержимое рисует экран (совместимый слой старого кита).
   */
  panel?: boolean;
}

/**
 * Управляемые вкладки по WAI-ARIA: roving tabindex и стрелки/Home/End
 * циклически двигают фокус и выбирают вкладку.
 */
export function Tabs({
  items,
  value,
  onChange,
  variant = 'pills',
  ariaLabel,
  children,
  className,
  panel = true,
}: TabsProps) {
  const baseId = useId();
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const ids = items.map((item) => item.id);
    if (ids.length === 0) {
      return;
    }
    const index = ids.indexOf(value);
    let nextId: string | undefined;
    if (event.key === 'ArrowRight') {
      nextId = ids[(index + 1) % ids.length];
    } else if (event.key === 'ArrowLeft') {
      nextId = ids[(index - 1 + ids.length) % ids.length];
    } else if (event.key === 'Home') {
      nextId = ids[0];
    } else if (event.key === 'End') {
      nextId = ids[ids.length - 1];
    }
    if (nextId === undefined) {
      return;
    }
    event.preventDefault();
    onChange(nextId);
    tabRefs.current.get(nextId)?.focus();
  };

  return (
    <div className={className}>
      <div
        role="tablist"
        aria-label={ariaLabel}
        className={cx('ds-tabs', `ds-tabs--${variant}`)}
        onKeyDown={handleKeyDown}
      >
        {items.map((item) => {
          const active = item.id === value;
          return (
            <button
              key={item.id}
              ref={(element) => {
                if (element) {
                  tabRefs.current.set(item.id, element);
                } else {
                  tabRefs.current.delete(item.id);
                }
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${item.id}`}
              aria-controls={panel ? `${baseId}-panel-${item.id}` : undefined}
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={cx('ds-tab', active && 'is-active')}
              onClick={() => onChange(item.id)}
            >
              {item.label}
              {item.badge}
            </button>
          );
        })}
      </div>
      {panel ? (
        <div
          role="tabpanel"
          id={`${baseId}-panel-${value}`}
          aria-labelledby={`${baseId}-tab-${value}`}
          tabIndex={0}
          className="ds-tabpanel"
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

export interface LinkTabItem {
  id: string;
  label: ReactNode;
  badge?: ReactNode;
  /** Внутренний маршрут SPA. */
  to?: string;
  href?: string;
}

export interface LinkTabsProps {
  items: LinkTabItem[];
  /** id активной вкладки (обычно выводится из текущего маршрута). */
  value: string;
  ariaLabel: string;
  variant?: 'pills' | 'underline';
  className?: string;
}

/**
 * Навигационные вкладки-ссылки: семантика <nav> + ссылки с aria-current="page"
 * (не tablist, потому что переключение меняет маршрут, а не панель).
 */
export function LinkTabs({
  items,
  value,
  ariaLabel,
  variant = 'underline',
  className,
}: LinkTabsProps) {
  return (
    <nav
      aria-label={ariaLabel}
      className={cx('ds-tabs', `ds-tabs--${variant}`, 'ds-tabs--links', className)}
    >
      {items.map((item) => {
        const active = item.id === value;
        const classes = cx('ds-tab', active && 'is-active');
        const badge = item.badge !== undefined ? (
          <span className="ds-tab-badge">{item.badge}</span>
        ) : null;
        if (item.to) {
          return (
            <Link
              key={item.id}
              to={item.to}
              className={classes}
              aria-current={active ? 'page' : undefined}
            >
              {item.label}
              {badge}
            </Link>
          );
        }
        return (
          <a
            key={item.id}
            href={item.href}
            className={classes}
            aria-current={active ? 'page' : undefined}
          >
            {item.label}
            {badge}
          </a>
        );
      })}
    </nav>
  );
}
