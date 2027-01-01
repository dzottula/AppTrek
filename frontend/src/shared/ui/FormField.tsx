import {
  Children,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react';
import { HelpHint } from '../ds/Tooltip';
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

/**
 * Слой совместимости: обёртка поля на классах дизайн-системы. Ошибка и hint
 * связаны с контролом через aria-describedby, ошибка помечает поле
 * aria-invalid; текст ошибки объявляется через role="alert".
 */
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
  const hintId = hint ? `${htmlFor}-hint` : undefined;
  const errorId = error ? `${htmlFor}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;

  const only = Children.count(children) === 1 ? Children.only(children) : null;
  const control = isValidElement(only)
    ? cloneElement(only as ReactElement<Record<string, unknown>>, {
        'aria-invalid': error ? true : undefined,
        'aria-describedby': describedBy,
      })
    : children;

  return (
    <div className={cx('ds-field', error ? 'is-invalid' : undefined, className)}>
      <label className="ds-field-label" htmlFor={htmlFor}>
        <span>{label}</span>
        {unit ? <span className="ds-field-unit">{unit}</span> : null}
        {help ? <HelpHint text={help} label={helpLabel} /> : null}
      </label>
      <div className="ds-control">{control}</div>
      {hint ? (
        <p className="ds-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="ds-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
