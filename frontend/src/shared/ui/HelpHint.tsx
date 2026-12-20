import { useRef, useState } from 'react';
import { cx } from './cx';

export interface HelpHintProps {
  /** The short help text shown on hover, focus, click or touch. */
  text: string;
  /** Accessible name; defaults to the help text. */
  label?: string;
  className?: string;
}

/**
 * Round "?" marker for non-obvious settings. Hover and keyboard focus reveal
 * the hint; click/touch toggles a pinned state; Escape closes it and returns
 * to the page.
 */
export function HelpHint({ text, label, className }: HelpHintProps) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  const open = hoverOpen || pinnedOpen;

  return (
    <button
      ref={ref}
      type="button"
      className={cx('help', open && 'open', className)}
      aria-label={label ?? text}
      aria-expanded={open}
      onMouseEnter={() => setHoverOpen(true)}
      onMouseLeave={() => setHoverOpen(false)}
      onFocus={() => setHoverOpen(true)}
      onBlur={() => setHoverOpen(false)}
      onClick={() => setPinnedOpen((current) => !current)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setPinnedOpen(false);
          ref.current?.blur();
        }
      }}
    >
      ?
      <span role="tooltip">{text}</span>
    </button>
  );
}
