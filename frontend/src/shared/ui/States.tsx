import type { ReactNode } from 'react';
import {
  EmptyState as DsEmptyState,
  ErrorState as DsErrorState,
  LoadingState as DsLoadingState,
} from '../ds/States';
import { Button } from './Button';

export interface EmptyStateProps {
  title?: ReactNode;
  description: ReactNode;
  action?: ReactNode;
  className?: string;
}

/** Слой совместимости: пустое состояние дизайн-системы с прежними пропсами. */
export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  if (title) {
    return (
      <DsEmptyState title={title} description={description} action={action} className={className} />
    );
  }
  return <DsEmptyState title={description} action={action} className={className} />;
}

export interface LoadingStateProps {
  label: ReactNode;
  className?: string;
}

/** Слой совместимости: состояние загрузки (role="status") дизайн-системы. */
export function LoadingState({ label, className }: LoadingStateProps) {
  return <DsLoadingState label={label} className={className} />;
}

export interface ErrorStateProps {
  description: ReactNode;
  /** Optional honest retry; only rendered when a retry is actually possible. */
  onRetry?: () => void;
  retryLabel?: ReactNode;
  className?: string;
}

/** Слой совместимости: состояние ошибки (role="alert") дизайн-системы. */
export function ErrorState({
  description,
  onRetry,
  retryLabel,
  className,
}: ErrorStateProps) {
  return (
    <DsErrorState
      description={description}
      className={className}
      action={
        onRetry && retryLabel ? <Button onClick={onRetry}>{retryLabel}</Button> : undefined
      }
    />
  );
}
