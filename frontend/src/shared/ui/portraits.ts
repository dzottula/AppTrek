import type { ColleagueRole } from '../../api/types';

/**
 * Стабильные URL из `frontend/public/portraits/`: без Vite-хэшей, чтобы
 * сохранённый в БД `portrait_path` не ломался при пересборке фронтенда.
 */

/** Постоянный портрет Даши (системного секретаря), UX-01 §4.1. */
export const DASHA_PORTRAIT: string = '/portraits/dasha.webp';

/** Локальная библиотека портретов ИИ-коллег; порядок зафиксирован p01…p19. */
export const COLLEAGUE_PORTRAITS: readonly string[] = [
  '/portraits/p01.webp',
  '/portraits/p02.webp',
  '/portraits/p03.webp',
  '/portraits/p04.webp',
  '/portraits/p05.webp',
  '/portraits/p06.webp',
  '/portraits/p07.webp',
  '/portraits/p08.webp',
  '/portraits/p09.webp',
  '/portraits/p10.webp',
  '/portraits/p11.webp',
  '/portraits/p12.webp',
  '/portraits/p13.webp',
  '/portraits/p14.webp',
  '/portraits/p15.webp',
  '/portraits/p16.webp',
  '/portraits/p17.webp',
  '/portraits/p18.webp',
  '/portraits/p19.webp',
];

/**
 * Разбиение библиотеки по роду (UX-01.3): состав половин зафиксирован по самим
 * изображениям и менять его нельзя. Вместе половины покрывают все 19 портретов
 * без пересечений; `dasha.webp` вне разбиения.
 */
export const FEMALE_PORTRAITS: readonly string[] = [
  '/portraits/p01.webp', '/portraits/p03.webp', '/portraits/p04.webp', '/portraits/p05.webp',
  '/portraits/p07.webp', '/portraits/p10.webp', '/portraits/p13.webp', '/portraits/p14.webp',
  '/portraits/p17.webp', '/portraits/p19.webp',
];

export const MALE_PORTRAITS: readonly string[] = [
  '/portraits/p02.webp', '/portraits/p06.webp', '/portraits/p08.webp', '/portraits/p09.webp',
  '/portraits/p11.webp', '/portraits/p12.webp', '/portraits/p15.webp', '/portraits/p16.webp',
  '/portraits/p18.webp',
];

/**
 * Детерминированный индекс портрета по строковому ключу (FNV-1a, uint32).
 * Без Math.random и Date: назначение вычисляется из идентификатора, поэтому
 * портрет не меняется при перезагрузке, смене темы или переименовании коллеги.
 */
export function portraitIndexForKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % COLLEAGUE_PORTRAITS.length;
}

/**
 * Портрет для нового коллеги в форме создания: детерминированно по ключу
 * (handle, иначе имя) из половины библиотеки, соответствующей выбранному роду
 * (UX-01.3). Без рода — прежний выбор по полной библиотеке, чтобы старые
 * вызовы и тесты остались валидными. Одна функция и для предпросмотра, и для
 * сохранения, чтобы показанный и отправленный `portrait_path` не разъехались.
 * Без Math.random и Date: выбор вычисляется из ключа.
 */
export function portraitForNewColleague(
  key: string,
  gender?: 'male' | 'female' | null,
): string {
  if (gender === 'female') {
    return FEMALE_PORTRAITS[portraitIndexForKey(key) % FEMALE_PORTRAITS.length];
  }
  if (gender === 'male') {
    return MALE_PORTRAITS[portraitIndexForKey(key) % MALE_PORTRAITS.length];
  }
  return COLLEAGUE_PORTRAITS[portraitIndexForKey(key)];
}

/**
 * Локальный путь ассета начинается с одинарного `/` (задел под будущую
 * загрузку); `//` и внешние схемы запрещены — сетевых запросов быть не должно.
 */
function isLocalPortraitPath(path: string | null | undefined): path is string {
  return (
    typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')
  );
}

export interface ColleaguePortraitSource {
  id: string;
  // Проектный каталог коллег (DOG-01.5 R2) роль не отдаёт: без роли
  // портрет системного секретаря просто не применяется.
  role?: ColleagueRole;
  participant_id?: string | null;
  portrait_path?: string | null;
}

export function portraitForColleague(colleague: ColleaguePortraitSource): string {
  if (colleague.role === 'system_secretary') {
    return DASHA_PORTRAIT;
  }
  if (isLocalPortraitPath(colleague.portrait_path)) {
    return colleague.portrait_path;
  }
  return COLLEAGUE_PORTRAITS[portraitIndexForKey(colleague.participant_id || colleague.id)];
}

/**
 * Чистый поиск коллеги по идентификатору участника: только по
 * `participant_id === id`, никогда по имени, display_name или handle.
 */
export function colleagueByParticipantId(
  colleagues: readonly ColleaguePortraitSource[],
  participantId: string,
): ColleaguePortraitSource | undefined {
  return colleagues.find(
    (colleague) => colleague.participant_id === participantId,
  );
}

/**
 * Индекс «participant_id → коллега» для страниц: строится один раз в useMemo,
 * чтобы поиск портрета в строке списка не пересобирал Map на каждый рендер.
 */
export function buildColleagueIndex(
  colleagues: readonly ColleaguePortraitSource[],
): Map<string, ColleaguePortraitSource> {
  const index = new Map<string, ColleaguePortraitSource>();
  colleagues.forEach((colleague) => {
    if (colleague.participant_id !== null && colleague.participant_id !== undefined) {
      index.set(colleague.participant_id, colleague);
    }
  });
  return index;
}

export type ColleaguePortraitContext =
  | readonly ColleaguePortraitSource[]
  | ReadonlyMap<string, ColleaguePortraitSource>;

/**
 * Инвариант «один коллега — один портрет»: ИИ-участник получает портрет
 * своего коллеги (Даша — `dasha.webp`, внешний коллега — свой `portrait_path`),
 * а без контекста коллег или для сирот — прежний детерминированный хэш.
 * Люди всегда без портрета — монограмма.
 */
export function portraitForParticipant(
  participant: { id: string; kind: string },
  colleagues?: ColleaguePortraitContext,
): string | undefined {
  if (participant.kind === 'human') {
    return undefined;
  }
  if (colleagues) {
    const colleague =
      'get' in colleagues
        ? colleagues.get(participant.id)
        : colleagueByParticipantId(colleagues, participant.id);
    if (colleague) {
      return portraitForColleague(colleague);
    }
  }
  return COLLEAGUE_PORTRAITS[portraitIndexForKey(participant.id)];
}
