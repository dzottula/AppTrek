import type { ReactNode } from 'react';
import { cx } from '../ui/cx';

export interface EmptyStateProps {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cx('ds-state', className)}>
      <p className="ds-state-title">{title}</p>
      {description ? <p className="ds-state-desc">{description}</p> : null}
      {action ? <div className="ds-state-action">{action}</div> : null}
    </div>
  );
}

export interface LoadingStateProps {
  label?: string;
  className?: string;
}

export function LoadingState({ label = 'Загрузка…', className }: LoadingStateProps) {
  return (
    <div role="status" className={cx('ds-state', className)}>
      <span className="ds-spinner ds-spinner--lg" aria-hidden="true" />
      <p className="ds-state-desc">{label}</p>
    </div>
  );
}

export interface ErrorStateProps {
  title?: string;
  description: string;
  action?: ReactNode;
  className?: string;
}

export function ErrorState({
  title = 'Ошибка',
  description,
  action,
  className,
}: ErrorStateProps) {
  return (
    <div role="alert" className={cx('ds-state', 'ds-state--error', className)}>
      <p className="ds-state-title">{title}</p>
      <p className="ds-state-desc">{description}</p>
      {action ? <div className="ds-state-action">{action}</div> : null}
    </div>
  );
}
