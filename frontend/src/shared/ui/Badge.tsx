import type { ReactNode } from 'react';
import { StatusBadge, Tag as DsTag, type StatusTone } from '../ds/Badge';

export type BadgeTone = 'neutral' | 'accent' | 'warn' | 'danger' | 'success';

const TONE_MAP: Record<BadgeTone, StatusTone> = {
  neutral: 'neutral',
  accent: 'accent',
  warn: 'warning',
  danger: 'danger',
  success: 'success',
};

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}

/** Слой совместимости: статусный бейдж дизайн-системы (цвет дублируется текстом). */
export function Badge({ tone = 'neutral', children, className }: BadgeProps) {
  return (
    <StatusBadge tone={TONE_MAP[tone]} className={className}>
      {children}
    </StatusBadge>
  );
}

/** Нейтральная метка-ключевое слово дизайн-системы. */
export function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return <DsTag className={className}>{children}</DsTag>;
}
