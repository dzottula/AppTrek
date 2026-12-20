import type { ReactNode } from 'react';
import { Button } from './Button';
import { cx } from './cx';
import { IconWarning } from './icons';

export interface EmptyStateProps {
  title?: ReactNode;
  description: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cx('state-block', 'state-empty', className)}>
      {title ? <span className="state-title">{title}</span> : null}
      <span>{description}</span>
      {action}
    </div>
  );
}

export interface LoadingStateProps {
  label: ReactNode;
  className?: string;
}

export function LoadingState({ label, className }: LoadingStateProps) {
  return (
    <div className={cx('state-block', 'state-loading', className)} role="status">
      <span>{label}</span>
    </div>
  );
}

export interface ErrorStateProps {
  description: ReactNode;
  /** Optional honest retry; only rendered when a retry is actually possible. */
  onRetry?: () => void;
  retryLabel?: ReactNode;
  className?: string;
}

export function ErrorState({
  description,
  onRetry,
  retryLabel,
  className,
}: ErrorStateProps) {
  return (
    <div className={cx('state-block', 'state-error', className)} role="alert">
      <IconWarning />
      <span className="state-title">{description}</span>
      {onRetry && retryLabel ? (
        <Button onClick={onRetry}>{retryLabel}</Button>
      ) : null}
    </div>
  );
}
