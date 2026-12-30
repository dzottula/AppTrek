import type { ReactNode } from 'react';
import { cx } from '../ui/cx';
import { IconCheck, IconInfo, IconWarning } from '../ui/icons';

export interface CardProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
  interactive?: boolean;
  className?: string;
  children?: ReactNode;
}

export function Card({
  title,
  subtitle,
  actions,
  footer,
  compact,
  interactive,
  className,
  children,
}: CardProps) {
  return (
    <section
      className={cx(
        'ds-card',
        compact && 'ds-card--compact',
        interactive && 'ds-card--interactive',
        className,
      )}
    >
      {title || actions ? (
        <header className="ds-card-head">
          <div>
            {title ? <h3 className="ds-card-title">{title}</h3> : null}
            {subtitle ? <p className="ds-card-subtitle">{subtitle}</p> : null}
          </div>
          {actions ? <div className="ds-card-actions">{actions}</div> : null}
        </header>
      ) : null}
      {children ? <div className="ds-card-body">{children}</div> : null}
      {footer ? <footer className="ds-card-foot">{footer}</footer> : null}
    </section>
  );
}

export type MetricTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent';

export interface MetricProps {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  tone?: MetricTone;
  className?: string;
}

export function Metric({ label, value, hint, tone, className }: MetricProps) {
  return (
    <div className={cx('ds-metric', tone && tone !== 'neutral' && `ds-metric--${tone}`, className)}>
      <span className="ds-metric-label">{label}</span>
      <span className="ds-metric-value">{value}</span>
      {hint ? <span className="ds-metric-hint">{hint}</span> : null}
    </div>
  );
}

export type AlertTone = 'info' | 'success' | 'warning' | 'danger';

export interface AlertProps {
  tone: AlertTone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function Alert({ tone, title, children, action, className }: AlertProps) {
  const Icon = tone === 'success' ? IconCheck : tone === 'info' ? IconInfo : IconWarning;
  return (
    <div
      className={cx('ds-alert', `ds-alert--${tone}`, className)}
      role={tone === 'warning' || tone === 'danger' ? 'alert' : 'status'}
    >
      <span className="ds-alert-icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <div className="ds-alert-content">
        {title ? <p className="ds-alert-title">{title}</p> : null}
        {children ? <p className="ds-alert-text">{children}</p> : null}
        {action ? <div className="ds-alert-action">{action}</div> : null}
      </div>
    </div>
  );
}
