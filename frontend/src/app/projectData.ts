import type { AppTrekApiClient } from '../api/client';
import type { Project, Task } from '../api/types';

export interface ProjectTasksGroup {
  project: Project;
  tasks: Task[];
  /** listTasks failed for this project: any aggregate over groups is incomplete. */
  failed: boolean;
}

export interface ProjectTasksResult {
  groups: ProjectTasksGroup[];
  /** How many available projects could not be loaded. */
  failedCount: number;
}

/**
 * Aggregates tasks over the projects available to the user. Partial failures
 * are reported honestly (failedCount) and never turned into a fake zero.
 */
export async function loadProjectTasks(
  client: AppTrekApiClient,
  projects: Project[],
): Promise<ProjectTasksResult> {
  const settled = await Promise.allSettled(
    projects.map(async (project) => ({
      project,
      tasks: await client.listTasks(project.id),
      failed: false,
    })),
  );
  const groups: ProjectTasksGroup[] = settled.map((entry, index) => {
    if (entry.status === 'fulfilled') {
      return entry.value;
    }
    return { project: projects[index], tasks: [], failed: true };
  });
  return {
    groups,
    failedCount: groups.filter((group) => group.failed).length,
  };
}

export function sumByState(groups: ProjectTasksGroup[], state: Task['state']): number {
  return groups.reduce(
    (total, group) =>
      total + group.tasks.filter((task) => task.state === state).length,
    0,
  );
}

export interface ProjectTaskCount {
  project: Project;
  count: number | null;
}

/** Lazy per-project task counts; a failed request stays null and renders as «—». */
export async function loadProjectTaskCounts(
  client: AppTrekApiClient,
  projects: Project[],
): Promise<ProjectTaskCount[]> {
  const settled = await Promise.allSettled(
    projects.map(async (project) => (await client.listTasks(project.id)).length),
  );
  return projects.map((project, index) => {
    const entry = settled[index];
    return {
      project,
      count: entry.status === 'fulfilled' ? entry.value : null,
    };
  });
}

/**
 * RU pluralization: один/две-четыре/пять. Pass [one, few, many]; for English
 * pass [singular, plural] as the first two forms.
 */
export function pluralize(
  count: number,
  forms: [string, string, string] | [string, string],
): string {
  if (forms.length === 2) {
    return count === 1 ? forms[0] : forms[1];
  }
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return forms[2];
  }
  if (mod10 === 1) {
    return forms[0];
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return forms[1];
  }
  return forms[2];
}

const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu',
  я: 'ya',
};

/**
 * Auto-slug from a project name: transliteration into [a-z0-9-], length
 * 2–64; falls back to project-<suffix> when nothing survives.
 */
export function slugifyName(name: string): string {
  const transliterated = name
    .toLowerCase()
    .split('')
    .map((char) => CYRILLIC[char] ?? char)
    .join('');
  let slug = transliterated
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  while (slug.length > 2 && !/[a-z0-9]$/.test(slug)) {
    slug = slug.slice(0, -1).replace(/-+$/g, '');
  }
  if (slug.length < 2) {
    const suffix =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 8)
        : String(Date.now()).slice(-8);
    slug = `project-${suffix}`;
  }
  return slug;
}
