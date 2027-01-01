import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../ui/cx';
import type { ButtonSize, ButtonVariant } from './Button';

export interface LinkButtonProps {
  /** Внутренний маршрут SPA (react-router Link). */
  to?: string;
  /** Внешняя/обычная ссылка. */
  href?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
  iconRight?: ReactNode;
  className?: string;
  children: ReactNode;
  target?: string;
  rel?: string;
  onClick?: () => void;
  'aria-current'?: 'page' | 'step' | 'location' | undefined;
}

/**
 * Ссылка в форме кнопки: те же варианты и размеры, что у Button, но
 * семантика ссылки (переход, а не действие). Внутренние маршруты — через
 * react-router Link, остальные — обычный <a>.
 */
export function LinkButton({
  to,
  href,
  variant = 'secondary',
  size = 'md',
  icon,
  iconRight,
  className,
  children,
  target,
  rel,
  onClick,
  'aria-current': ariaCurrent,
}: LinkButtonProps) {
  const classes = cx('ds-btn', `ds-btn--${variant}`, `ds-btn--${size}`, className);
  const content = (
    <>
      {icon}
      {children}
      {iconRight}
    </>
  );
  if (to) {
    return (
      <Link to={to} className={classes} onClick={onClick} aria-current={ariaCurrent}>
        {content}
      </Link>
    );
  }
  return (
    <a
      href={href}
      className={classes}
      target={target}
      rel={rel ?? (target === '_blank' ? 'noreferrer' : undefined)}
      onClick={onClick}
      aria-current={ariaCurrent}
    >
      {content}
    </a>
  );
}
