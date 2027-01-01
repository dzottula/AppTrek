import { Avatar as DsAvatar } from '../ds/Avatar';

export interface AvatarProps {
  name: string;
  /** 30 compact, 38 default, 76 large. */
  size?: 30 | 38 | 76;
  className?: string;
  /** URL портрета; без него или при ошибке загрузки — честная монограмма. */
  portrait?: string;
}

/** Слой совместимости: аватар дизайн-системы с прежними пропсами. */
export function Avatar({ name, size = 38, className, portrait }: AvatarProps) {
  return <DsAvatar name={name} size={size} className={className} portrait={portrait} />;
}
