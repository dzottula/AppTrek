/**
 * Разделы карточки проекта (PRJ-01.2) и запоминание последнего открытого
 * раздела для каждого проекта. Прямой URL всегда имеет приоритет: значение
 * из адреса записывается сюда, а индексный маршрут `/projects/:id` читает
 * его как восстановление контекста проекта.
 */
export const PROJECT_SECTION_KEYS = [
  'overview',
  'strategy',
  'plan',
  'board',
  'ideas',
  'knowledge',
  'team',
  'statistics',
  'settings',
] as const;

export type ProjectSection = (typeof PROJECT_SECTION_KEYS)[number];

export const DEFAULT_PROJECT_SECTION: ProjectSection = 'overview';

/** Маршруты проекта, которые не являются вкладками, но сохраняют проект. */
export const EXTRA_PROJECT_ROUTES = ['pulse', 'discussions', 'documents'] as const;

export const PROJECT_SECTIONS_KEY = 'apptrek.projectSections';

export function isProjectSection(value: unknown): value is ProjectSection {
  return (
    typeof value === 'string' &&
    (PROJECT_SECTION_KEYS as readonly string[]).includes(value)
  );
}

function readSectionMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PROJECT_SECTIONS_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && isProjectSection(value)) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeProjectSection(projectId: string, section: ProjectSection): void {
  try {
    const map = readSectionMap();
    if (map[projectId] === section) {
      return;
    }
    map[projectId] = section;
    localStorage.setItem(PROJECT_SECTIONS_KEY, JSON.stringify(map));
  } catch {
    // Persistence is best-effort only.
  }
}

export function lastProjectSection(projectId: string): ProjectSection {
  const stored = readSectionMap()[projectId];
  return isProjectSection(stored) ? stored : DEFAULT_PROJECT_SECTION;
}
