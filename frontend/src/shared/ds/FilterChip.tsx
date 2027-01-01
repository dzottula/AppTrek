import type { ReactNode } from 'react';
import { cx } from '../ui/cx';

export interface FilterChipProps {
  children: ReactNode;
  /** Выбранный фильтр: заливка `--sel`, акцентный текст, aria-pressed="true". */
  selected?: boolean;
  onClick?: () => void;
  count?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/** Интерактивный чип-фильтр: кнопка с aria-pressed и видимым состоянием выбора. */
export function FilterChip({
  children,
  selected = false,
  onClick,
  count,
  disabled,
  className,
}: FilterChipProps) {
  return (
    <button
      type="button"
      className={cx('ds-chip', selected && 'is-selected', className)}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="ds-chip-label">{children}</span>
      {count !== undefined ? <span className="ds-chip-count">{count}</span> : null}
    </button>
  );
}
