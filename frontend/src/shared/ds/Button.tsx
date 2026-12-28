import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cx } from '../ui/cx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Pending честно блокирует кнопку и показывает крутящийся индикатор. */
  pending?: boolean;
  icon?: ReactNode;
  iconRight?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant = 'secondary',
      size = 'md',
      pending = false,
      icon,
      iconRight,
      disabled,
      className,
      type = 'button',
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        className={cx(
          'ds-btn',
          `ds-btn--${variant}`,
          `ds-btn--${size}`,
          className,
        )}
        disabled={disabled || pending}
        aria-busy={pending || undefined}
        {...rest}
      >
        {pending ? <span className="ds-spinner" aria-hidden="true" /> : null}
        {icon}
        {children}
        {iconRight}
      </button>
    );
  },
);

export type IconButtonVariant = 'ghost' | 'secondary' | 'primary' | 'danger';
export type IconButtonSize = 'sm' | 'md';

export interface IconButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Доступное имя; обязательно, потому что внутри только картинка. */
  label: string;
  size?: IconButtonSize;
  variant?: IconButtonVariant;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    { label, size = 'md', variant = 'ghost', type = 'button', className, children, ...rest },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={label}
        className={cx(
          'ds-icon-btn',
          `ds-icon-btn--${variant}`,
          `ds-icon-btn--${size}`,
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    );
  },
);
