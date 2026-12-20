import { cx } from './cx';

const PALETTE = [
  '#1f6f5c',
  '#3d6db5',
  '#7a4fb0',
  '#b4531a',
  '#8a6d1f',
  '#4a7a2c',
  '#a03a5e',
  '#2c7a8a',
];

function colorFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

function initialsFor(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return '?';
  }
  const first = words[0].charAt(0);
  const second = words.length > 1 ? words[1].charAt(0) : '';
  return (first + second).toUpperCase();
}

export interface AvatarProps {
  name: string;
  /** 30 compact, 38 default, 76 large (design system §3). */
  size?: 30 | 38 | 76;
  className?: string;
}

/**
 * A monogram portrait with a deterministic color derived from the name.
 * Drawn human portraits arrive in a later stage; this is an honest placeholder.
 */
export function Avatar({ name, size = 38, className }: AvatarProps) {
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      className={cx(
        'avatar',
        size === 76 && 'big',
        size === 30 && 'small',
        className,
      )}
      style={{ backgroundColor: colorFor(name) }}
    >
      {initialsFor(name)}
    </span>
  );
}
