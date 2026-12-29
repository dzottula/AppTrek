import type { ReactNode } from 'react';
import { cx } from '../ui/cx';

export type StatusTone =
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  | 'neutral'
  | 'accent';

export interface StatusBadgeProps {
  tone: StatusTone;
  children: ReactNode;
  dot?: boolean;
  className?: string;
}

/** Статусный бейдж: цвет дублируется текстом, поэтому только цветом информация не теряется. */
export function StatusBadge({
  tone,
  children,
  dot = true,
  className,
}: StatusBadgeProps) {
  return (
    <span className={cx('ds-status', `ds-status--${tone}`, className)}>
      {dot ? <span className="ds-status-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export interface TagProps {
  children: ReactNode;
  className?: string;
}

export function Tag({ children, className }: TagProps) {
  return <span className={cx('ds-tag', className)}>{children}</span>;
}
