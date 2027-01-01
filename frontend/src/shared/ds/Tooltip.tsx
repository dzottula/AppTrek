import { useId, useRef, useState, type ReactNode } from 'react';
import { cx } from '../ui/cx';

export interface TooltipProps {
  /** Текст подсказки — единственный носитель подсказки (не дублируется в разметке). */
  text: string;
  children: ReactNode;
  className?: string;
}

/**
 * Обёртка с всплывающей подсказкой: показывается по наведению и фокусу
 * внутри, Escape закрывает подсказку и не закрывает родительский слой.
 */
export function Tooltip({ text, children, className }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const tipId = useId();
  const wrapRef = useRef<HTMLSpanElement>(null);
  return (
    <span
      ref={wrapRef}
      className={cx('ds-tooltip-wrap', className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!wrapRef.current?.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      {children}
      {open ? (
        <span role="tooltip" id={tipId} className="ds-tooltip">
          {text}
        </span>
      ) : null}
    </span>
  );
}

export interface HelpHintProps {
  /** Короткий текст помощи; показывается по наведению, фокусу и клику. */
  text: string;
  /** Доступное имя кнопки; по умолчанию — сам текст помощи. */
  label?: string;
  className?: string;
}

/**
 * Круглый знак «?» для неочевидных настроек: наведение и фокус показывают
 * подсказку, клик фиксирует её, Escape снимает фиксацию и уводит фокус.
 */
export function HelpHint({ text, label, className }: HelpHintProps) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const tipId = useId();
  const open = hoverOpen || pinnedOpen;

  return (
    <button
      ref={ref}
      type="button"
      className={cx('ds-help', open && 'is-open', className)}
      aria-label={label ?? text}
      aria-expanded={open}
      aria-describedby={open ? tipId : undefined}
      onMouseEnter={() => setHoverOpen(true)}
      onMouseLeave={() => setHoverOpen(false)}
      onFocus={() => setHoverOpen(true)}
      onBlur={() => setHoverOpen(false)}
      onClick={() => setPinnedOpen((current) => !current)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setPinnedOpen(false);
          setHoverOpen(false);
          ref.current?.blur();
        }
      }}
    >
      <span aria-hidden="true">?</span>
      {open ? (
        <span role="tooltip" id={tipId} className="ds-help-tip">
          {text}
        </span>
      ) : null}
    </button>
  );
}
