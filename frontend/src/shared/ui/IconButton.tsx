import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { IconButton as DsIconButton } from '../ds/Button';

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Обязательное доступное имя; оно же — нативная подсказка. */
  label: string;
  pending?: boolean;
}

/** Слой совместимости: рендер — иконочная кнопка дизайн-системы (secondary). */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    { label, pending = false, disabled, type = 'button', children, ...rest },
    ref,
  ) {
    return (
      <DsIconButton
        ref={ref}
        label={label}
        size="md"
        variant="secondary"
        type={type}
        disabled={disabled || pending}
        aria-busy={pending || undefined}
        {...rest}
      >
        {children}
      </DsIconButton>
    );
  },
);
