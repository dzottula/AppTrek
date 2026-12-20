import type { ColleagueRole } from '../api/types';

export type PersonaGender = 'male' | 'female';

export interface GeneratedPersona {
  name: string;
  gender: PersonaGender;
  handle: string;
  role: ColleagueRole;
  legend: string;
  traits: string;
}

/**
 * Согласованные списки: имя всегда совместимо с родом, легенда описывает
 * профессиональный подход, а не реальные заслуги (§6.1). Ползунков нет.
 */
const FIRST_NAMES: Record<PersonaGender, string[]> = {
  male: ['Марк', 'Оливер', 'Тимур', 'Артём', 'Виктор', 'Лев', 'Глеб', 'Данила'],
  female: ['Эмма', 'Алиса', 'Елена', 'Ника', 'Вера', 'Софья', 'Мира', 'Даря'],
};

const ROLES: ColleagueRole[] = ['developer', 'reviewer'];

const LEGENDS: Record<PersonaGender, string[]> = {
  male: [
    'Предпочитает надёжные и проверяемые решения; перед изменением изучает существующий код и предлагает минимальный дифф.',
    'Любит находить альтернативные подходы и объяснять компромиссы; не торопится с выводами и проверяет гипотезы на практике.',
    'Ведёт работу от простого к сложному: сначала работающий минимум, затем аккуратные улучшения с обоснованием.',
  ],
  female: [
    'Предпочитает надёжные и проверяемые решения; перед изменением изучает существующий код и предлагает минимальный дифф.',
    'Любит находить альтернативные подходы и объяснять компромиссы; не торопится с выводами и проверяет гипотезы на практике.',
    'Ведёт работу от простого к сложному: сначала работающий минимум, затем аккуратные улучшения с обоснованием.',
  ],
};

const TRAITS: Record<PersonaGender, string[]> = {
  male: [
    'Системность, лаконичность, спокойный тон без лишних оправданий.',
    'Любознательность и дипломатичность; внимательно слушает и уточняет условия.',
    'Принципиальность и внимательность к деталям; честно сообщает о рисках.',
  ],
  female: [
    'Системность, лаконичность, спокойный тон без лишних оправданий.',
    'Любознательность и дипломатичность; внимательно слушает и уточняет условия.',
    'Принципиальность и внимательность к деталям; честно сообщает о рисках.',
  ],
};

const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu',
  я: 'ya',
};

/** Транслит имени в допустимый handle [a-z0-9_.-]{3,32}. */
export function handleFromName(name: string): string {
  const transliterated = name
    .toLowerCase()
    .split('')
    .map((char) => CYRILLIC[char] ?? char)
    .join('');
  return transliterated
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 32);
}

/** Handle с честной проверкой формата и суффиксом при коллизии. */
export function uniqueHandle(name: string, taken: Iterable<string>): string {
  const base = handleFromName(name);
  const used = new Set(taken);
  if (base.length >= 3 && !used.has(base)) {
    return base;
  }
  let candidate = base.length > 0 ? base : 'colleague';
  let suffix = 2;
  while (used.has(candidate) || candidate.length < 3) {
    const stem = candidate.slice(0, 32 - String(suffix).length - 1);
    candidate = `${stem}.${suffix}`;
    suffix += 1;
    if (suffix > 999) {
      candidate = `${candidate.slice(0, 24)}.${Date.now()}`;
      break;
    }
  }
  return candidate;
}

function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/**
 * Собирает согласованную персону целиком: имя, род, handle, роль, легенду и
 * характер. Существующие handle учитываются, чтобы избежать коллизий. Род
 * можно задать явно: перегенерация сохраняет род, имя не меняет пол (CR-05).
 * Системный секретарь не выбирается случайно: создание единственной Даши —
 * отдельный разрешённый сценарий, не обычная форма коллеги.
 */
export function generatePersona(
  takenHandles: Iterable<string> = [],
  gender?: PersonaGender,
): GeneratedPersona {
  const resolvedGender: PersonaGender = gender ?? (Math.random() < 0.5 ? 'male' : 'female');
  const name = pick(FIRST_NAMES[resolvedGender]);
  return {
    name,
    gender: resolvedGender,
    handle: uniqueHandle(name, takenHandles),
    role: pick(ROLES),
    legend: pick(LEGENDS[resolvedGender]),
    traits: pick(TRAITS[resolvedGender]),
  };
}

/** Род в русской грамматической форме (Он/Она). */
export function genderLabel(gender: PersonaGender, lang: 'ru' | 'en'): string {
  if (lang === 'en') {
    return gender === 'male' ? 'He' : 'She';
  }
  return gender === 'male' ? 'Он' : 'Она';
}
