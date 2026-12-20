import type { ReactNode } from 'react';
import { cx } from './cx';

export interface PanelProps {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Panel({ title, actions, children, className }: PanelProps) {
  return (
    <section className={cx('panel', className)}>
      {title || actions ? (
        <div className="panel-head">
          {title ? <h3>{title}</h3> : null}
          {actions ? <div className="row">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export interface MetricProps {
  label: ReactNode;
  value: ReactNode;
}

export function Metric({ label, value }: MetricProps) {
  return (
    <div className="panel metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
}
