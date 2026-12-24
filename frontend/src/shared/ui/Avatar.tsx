import { useState } from 'react';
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
  /** URL портрета; без него или при ошибке загрузки — прежняя монограмма. */
  portrait?: string;
}

/**
 * Drawn portrait when one is supplied, otherwise an honest monogram
 * placeholder with a deterministic color derived from the name.
 */
export function Avatar({ name, size = 38, className, portrait }: AvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showPortrait = portrait !== undefined && portrait !== failedSrc;

  if (!showPortrait) {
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

  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      className={cx(
        'avatar',
        'portrait',
        size === 76 && 'big',
        size === 30 && 'small',
        className,
      )}
    >
      <img
        src={portrait}
        alt=""
        draggable={false}
        onError={() => setFailedSrc(portrait)}
      />
    </span>
  );
}
