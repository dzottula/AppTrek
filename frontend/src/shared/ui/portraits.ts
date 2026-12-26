import type { ColleagueRole } from '../../api/types';
import p01 from '../../assets/portraits/p01.webp';
import p02 from '../../assets/portraits/p02.webp';
import p03 from '../../assets/portraits/p03.webp';
import p04 from '../../assets/portraits/p04.webp';
import p05 from '../../assets/portraits/p05.webp';
import p06 from '../../assets/portraits/p06.webp';
import p07 from '../../assets/portraits/p07.webp';
import p08 from '../../assets/portraits/p08.webp';
import p09 from '../../assets/portraits/p09.webp';
import p10 from '../../assets/portraits/p10.webp';
import p11 from '../../assets/portraits/p11.webp';
import p12 from '../../assets/portraits/p12.webp';
import p13 from '../../assets/portraits/p13.webp';
import p14 from '../../assets/portraits/p14.webp';
import p15 from '../../assets/portraits/p15.webp';
import p16 from '../../assets/portraits/p16.webp';
import p17 from '../../assets/portraits/p17.webp';
import p18 from '../../assets/portraits/p18.webp';
import p19 from '../../assets/portraits/p19.webp';
import dasha from '../../assets/portraits/dasha.webp';

/** Постоянный портрет Даши (системного секретаря), UX-01 §4.1. */
export const DASHA_PORTRAIT: string = dasha;

/** Локальная библиотека портретов ИИ-коллег; порядок зафиксирован p01…p19. */
export const COLLEAGUE_PORTRAITS: readonly string[] = [
  p01,
  p02,
  p03,
  p04,
  p05,
  p06,
  p07,
  p08,
  p09,
  p10,
  p11,
  p12,
  p13,
  p14,
  p15,
  p16,
  p17,
  p18,
  p19,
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
