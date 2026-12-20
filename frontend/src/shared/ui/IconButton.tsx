import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cx } from './cx';

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required accessible name; also used as the native tooltip. */
  label: string;
  pending?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    { label, pending = false, disabled, className, type = 'button', children, ...rest },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        className={cx('icon-button', className)}
        aria-label={label}
        title={label}
        disabled={disabled || pending}
        aria-busy={pending || undefined}
        {...rest}
      >
        {children}
      </button>
    );
  },
);
