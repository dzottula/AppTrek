import { useId } from 'react';
import { cx } from '../ui/cx';

export interface SwitchProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
}

/**
 * Кнопка с role="switch": label не оборачивает кнопку, связь через
 * aria-labelledby на видимый текст.
 */
export function Switch({
  label,
  description,
  checked,
  onChange,
  disabled,
  id,
  className,
}: SwitchProps) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = `${switchId}-label`;
  const descriptionId = description ? `${switchId}-desc` : undefined;
  return (
    <div className={cx('ds-switch-row', className)}>
      <button
        type="button"
        id={switchId}
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        className="ds-switch"
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="ds-switch-track" aria-hidden="true">
          <span className="ds-switch-thumb" aria-hidden="true" />
        </span>
      </button>
      <span className="ds-switch-label" id={labelId}>
        {label}
        {description ? (
          <span id={descriptionId} className="ds-switch-desc">
            {description}
          </span>
        ) : null}
      </span>
    </div>
  );
}
