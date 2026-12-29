import { useId } from 'react';
import { cx } from '../ui/cx';

export interface CheckboxProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
}

export function Checkbox({
  label,
  description,
  checked,
  onChange,
  disabled,
  id,
  className,
}: CheckboxProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const descriptionId = description ? `${inputId}-desc` : undefined;
  return (
    <div className={cx('ds-checkbox', className)}>
      <input
        id={inputId}
        type="checkbox"
        className="ds-checkbox-input"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        aria-describedby={descriptionId}
      />
      <label htmlFor={inputId} className="ds-checkbox-label">
        <span className="ds-checkbox-text">
          <span className="ds-checkbox-title">{label}</span>
          {description ? (
            <span id={descriptionId} className="ds-checkbox-desc">
              {description}
            </span>
          ) : null}
        </span>
      </label>
    </div>
  );
}
