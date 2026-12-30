import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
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
              aria-controls={`${baseId}-panel-${item.id}`}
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
      <div
        role="tabpanel"
        id={`${baseId}-panel-${value}`}
        aria-labelledby={`${baseId}-tab-${value}`}
        tabIndex={0}
        className="ds-tabpanel"
      >
        {children}
      </div>
    </div>
  );
}
