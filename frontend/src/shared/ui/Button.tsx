import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Button as DsButton } from '../ds/Button';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** Pending честно блокирует кнопку и показывает крутящийся индикатор. */
  pending?: boolean;
}

/**
 * Слой совместимости: прежние имя и пропсы, рендер — кнопка дизайн-системы
 * (shared/ds). Файл удаляется на этапе Э9 миграции.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button({ variant = 'secondary', pending = false, ...rest }, ref) {
    return <DsButton ref={ref} variant={variant} size="md" pending={pending} {...rest} />;
  },
);
