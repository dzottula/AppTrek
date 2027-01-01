import type { ReactNode } from 'react';
import { Card, Metric as DsMetric } from '../ds/Card';
import { cx } from './cx';

export interface PanelProps {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * Слой совместимости: Panel рендерится карточкой дизайн-системы (Card).
 * Класс ds-compat-panel сохраняет прежний внешний отступ секций.
 */
export function Panel({ title, actions, children, className }: PanelProps) {
  return (
    <Card title={title} actions={actions} className={cx('ds-compat-panel', className)}>
      {children}
    </Card>
  );
}

export interface MetricProps {
  label: ReactNode;
  value: ReactNode;
}

/** Слой совместимости: прежняя карточка-метрика на основе Metric дизайн-системы. */
export function Metric({ label, value }: MetricProps) {
  return (
    <Card className="ds-compat-metric">
      <DsMetric label={label} value={value} />
    </Card>
  );
}
