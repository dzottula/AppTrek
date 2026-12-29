import { useState } from 'react';
import { cx } from '../ui/cx';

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

const STATUS_LABEL: Record<NonNullable<AvatarProps['status']>, string> = {
  online: 'В сети',
  offline: 'Не в сети',
  busy: 'Занят',
};

export interface AvatarProps {
  name: string;
  size?: 24 | 30 | 38 | 48 | 76;
  /** URL портрета: рисованное изображение, иначе — честная монограмма. */
  portrait?: string;
  status?: 'online' | 'offline' | 'busy';
  className?: string;
}

export function Avatar({ name, size = 38, portrait, status, className }: AvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // Локальные портреты отдаёт приложение; внешние ссылки не поддерживаются.
  const showPortrait =
    portrait !== undefined &&
    portrait.startsWith('/') &&
    !portrait.startsWith('//') &&
    portrait !== failedSrc;
  const statusLabel = status ? STATUS_LABEL[status] : undefined;

  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      className={cx('ds-avatar', `ds-avatar--${size}`, className)}
    >
      {showPortrait ? (
        <img
          src={portrait}
          alt=""
          draggable={false}
          onError={() => setFailedSrc(portrait)}
        />
      ) : (
        <span className="ds-avatar-mono" aria-hidden="true" style={{ backgroundColor: colorFor(name) }}>
          {initialsFor(name)}
        </span>
      )}
      {status ? (
        <span
          className={cx('ds-avatar-status', `ds-avatar-status--${status}`)}
          role="img"
          aria-label={statusLabel}
          title={statusLabel}
        />
      ) : null}
    </span>
  );
}
