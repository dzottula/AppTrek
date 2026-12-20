import type { ReactNode } from 'react';
import { HelpHint } from './HelpHint';
import { cx } from './cx';

export interface FormFieldProps {
  label: ReactNode;
  htmlFor: string;
  children: ReactNode;
  hint?: ReactNode;
  /** Trailing unit text next to the label, e.g. "сек" or "токенов". */
  unit?: ReactNode;
  /** Help hint text for non-obvious fields; rendered as the round "?" control. */
  help?: string;
  helpLabel?: string;
  error?: ReactNode;
  className?: string;
}

export function FormField({
  label,
  htmlFor,
  children,
  hint,
  unit,
  help,
  helpLabel,
  error,
  className,
}: FormFieldProps) {
  return (
    <div className={cx('form-field', error ? 'invalid' : null, className)}>
      <label htmlFor={htmlFor}>
        <span>{label}</span>
        {unit ? <span className="muted">{unit}</span> : null}
        {help ? <HelpHint text={help} label={helpLabel} /> : null}
      </label>
      {children}
      {error ? (
        <span className="error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="hint">{hint}</span>
      ) : null}
    </div>
  );
}