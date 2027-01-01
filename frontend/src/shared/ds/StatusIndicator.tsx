import type { ReactNode } from 'react';
import { cx } from '../ui/cx';

export type StatusIndicatorTone = 'online' | 'offline' | 'pending';

export interface StatusIndicatorProps {
  tone: StatusIndicatorTone;
  label: ReactNode;
  className?: string;
  /** Подсказка при наведении (когда подпись скрыта на узком экране). */
  title?: string;
}

/**
 * Индикатор состояния потока/соединения (SSE, фоновая задача): точка или
 * спиннер плюс текст — смысл не передаётся одним цветом. role="status".
 */
export function StatusIndicator({
  tone,
  label,
  className,
  title,
}: StatusIndicatorProps) {
  return (
    <span
      role="status"
      title={title}
      className={cx('ds-status-indicator', `ds-status-indicator--${tone}`, className)}
    >
      {tone === 'pending' ? (
        <span className="ds-spinner ds-status-indicator-spinner" aria-hidden="true" />
      ) : (
        <span className="ds-status-indicator-dot" aria-hidden="true" />
      )}
      <span className="ds-status-indicator-label">{label}</span>
    </span>
  );
}
