import { useId, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { cx } from '../ui/cx';
import { IconChevronDown, IconClose, IconSearch } from '../ui/icons';
import type { InputHTMLAttributes } from 'react';
import { IconButton } from './Button';

interface FieldShellProps {
  label: string;
  required?: boolean;
  htmlFor: string;
  hint?: string;
  hintId?: string;
  error?: string;
  errorId?: string;
  containerClassName?: string;
  controlClassName?: string;
  children: ReactNode;
}

/** Общий каркас поля: подпись, контрол, hint и error с aria-связкой. */
function FieldShell({
  label,
  required,
  htmlFor,
  hint,
  hintId,
  error,
  errorId,
  containerClassName,
  controlClassName,
  children,
}: FieldShellProps) {
  return (
    <div className={cx('ds-field', containerClassName)}>
      <label className="ds-field-label" htmlFor={htmlFor}>
        {label}
        {required ? (
          <span className="ds-required" aria-hidden="true">
            {' '}
            *
          </span>
        ) : null}
      </label>
      <div className={cx('ds-control', controlClassName)}>{children}</div>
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

interface FieldMeta {
  id: string;
  hintId: string | undefined;
  errorId: string | undefined;
  describedBy: string | undefined;
}

/** id поля: переданный явно или автогенерированный; hint/error наследуют его. */
function useFieldMeta(explicitId: string | undefined, hint?: string, error?: string): FieldMeta {
  const autoId = useId();
  const id = explicitId ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId]
    .filter((value): value is string => Boolean(value))
    .join(' ');
  return { id, hintId, errorId, describedBy: describedBy || undefined };
}

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  label: string;
  hint?: string;
  error?: string;
  id?: string;
  containerClassName?: string;
}

export function Input({
  label,
  hint,
  error,
  id,
  containerClassName,
  className,
  required,
  disabled,
  ...rest
}: InputProps) {
  const meta = useFieldMeta(id, hint, error);
  return (
    <FieldShell
      label={label}
      required={required}
      htmlFor={meta.id}
      hint={hint}
      hintId={meta.hintId}
      error={error}
      errorId={meta.errorId}
      containerClassName={containerClassName}
    >
      <input
        id={meta.id}
        className={cx('ds-input', className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={meta.describedBy}
        required={required}
        disabled={disabled}
        {...rest}
      />
    </FieldShell>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id' | 'children'> {
  options: SelectOption[];
  label: string;
  hint?: string;
  error?: string;
  id?: string;
  containerClassName?: string;
}

export function Select({
  options,
  label,
  hint,
  error,
  id,
  containerClassName,
  className,
  required,
  disabled,
  ...rest
}: SelectProps) {
  const meta = useFieldMeta(id, hint, error);
  return (
    <FieldShell
      label={label}
      required={required}
      htmlFor={meta.id}
      hint={hint}
      hintId={meta.hintId}
      error={error}
      errorId={meta.errorId}
      containerClassName={containerClassName}
      controlClassName="ds-select-wrap"
    >
      <select
        id={meta.id}
        className={cx('ds-select', className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={meta.describedBy}
        required={required}
        disabled={disabled}
        {...rest}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <span className="ds-select-arrow" aria-hidden="true">
        <IconChevronDown size={16} />
      </span>
    </FieldShell>
  );
}

export interface TextareaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'id' | 'children'> {
  label: string;
  hint?: string;
  error?: string;
  id?: string;
  containerClassName?: string;
}

export function Textarea({
  label,
  hint,
  error,
  id,
  containerClassName,
  className,
  required,
  disabled,
  ...rest
}: TextareaProps) {
  const meta = useFieldMeta(id, hint, error);
  return (
    <FieldShell
      label={label}
      required={required}
      htmlFor={meta.id}
      hint={hint}
      hintId={meta.hintId}
      error={error}
      errorId={meta.errorId}
      containerClassName={containerClassName}
    >
      <textarea
        id={meta.id}
        className={cx('ds-textarea', className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={meta.describedBy}
        required={required}
        disabled={disabled}
        {...rest}
      />
    </FieldShell>
  );
}

export interface SearchInputProps {
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  /** Доступное имя кнопки очистки (локализуется вызывающим). */
  clearLabel?: string;
  autoFocus?: boolean;
}

export function SearchInput({
  ariaLabel,
  value,
  onChange,
  onClear,
  placeholder,
  className,
  disabled,
  clearLabel = 'Очистить',
  autoFocus,
}: SearchInputProps) {
  const handleClear = () => {
    if (onClear) {
      onClear();
    } else {
      onChange('');
    }
  };
  return (
    <div className={cx('ds-search', className)}>
      <span className="ds-search-icon" aria-hidden="true">
        <IconSearch size={16} />
      </span>
      <input
        type="search"
        className="ds-input ds-search-input"
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(event) => onChange(event.target.value)}
      />
      {value ? (
        <IconButton
          label={clearLabel}
          size="sm"
          className="ds-search-clear"
          onClick={handleClear}
        >
          <IconClose size={14} />
        </IconButton>
      ) : null}
    </div>
  );
}
