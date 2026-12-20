import type { ReactNode } from 'react';
import { cx } from './cx';

export type BadgeTone = 'neutral' | 'accent' | 'warn' | 'danger' | 'success';

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}

const TONE_CLASS: Record<BadgeTone, string | null> = {
  neutral: null,
  accent: 'accent',
  warn: 'warn',
  danger: 'danger',
  success: 'accent',
};

export function Badge({ tone = 'neutral', children, className }: BadgeProps) {
  const toneClass = TONE_CLASS[tone];
  return (
    <span className={cx('badge', toneClass, className)}>{children}</span>
  );
}

/** Tag is a neutral keyword marker; kept as a distinct name for semantics. */
export function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx('tag', className)}>{children}</span>;
}
