export function readStringArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function writeStringArray(key: string, value: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Persistence is best-effort only.
  }
}

export function readStoredString(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStoredString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Persistence is best-effort only.
  }
}

export function removeStoredItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Persistence is best-effort only.
  }
}

export const FAV_PROJECTS_KEY = 'apptrek.favProjects';
export const PROJECT_RECENCY_KEY = 'apptrek.projectRecency';
/**
 * Выбранный проект оболочки хранится независимо от текущего адреса (CR-02):
 * на глобальных страницах и адресуемых карточках контекст проекта не теряется.
 * Восстановление проверяется по списку доступных проектов.
 */
export const SELECTED_PROJECT_KEY = 'apptrek.selectedProject';
