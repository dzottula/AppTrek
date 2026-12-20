import type { AppTrekApiClient } from '../api/client';
import type { ModelRun } from '../api/types';

export interface RunsPageResult {
  runs: ModelRun[];
  /** Server-reported total for the same filter — not the page size. */
  total: number;
  /** Загрузка остановлена лимитом страниц: выборка заведомо неполная (CR-07). */
  truncated: boolean;
}

const PAGE_SIZE = 200;

/**
 * Полная выборка прогонов с серверной фильтрацией по проекту и ограниченной
 * пагинацией (CR-07). Размер страницы не выдаётся за total: при усечении
 * результат помечается неполным.
 */
export async function listRunsFull(
  client: AppTrekApiClient,
  options: { projectId?: string | null; maxPages?: number } = {},
): Promise<RunsPageResult> {
  const maxPages = options.maxPages ?? 5;
  const first = await client.listModelRuns(
    PAGE_SIZE,
    0,
    options.projectId ?? null,
  );
  const runs = [...first.runs];
  const total = first.total;
  let offset = runs.length;
  let pages = 1;
  while (runs.length < total && pages < maxPages) {
    const page = await client.listModelRuns(
      PAGE_SIZE,
      offset,
      options.projectId ?? null,
    );
    if (page.runs.length === 0) {
      break;
    }
    runs.push(...page.runs);
    offset += page.runs.length;
    pages += 1;
  }
  return { runs, total, truncated: runs.length < total };
}
