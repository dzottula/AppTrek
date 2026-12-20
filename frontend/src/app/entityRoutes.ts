import type { ContextEntityKind } from './context/ContextPanelProvider';

export interface EntityRouteMatch {
  kind: ContextEntityKind;
  id: string;
}

export interface BackgroundLocation {
  pathname: string;
  search: string;
}

/**
 * Адресуемые маршруты сущностей: панель открывается поверх исходного экрана,
 * а исходный экран остаётся смонтированным (CR-01/CR-02).
 */
const ENTITY_ROUTE_PATTERNS: Array<{
  pattern: RegExp;
  kind: ContextEntityKind;
}> = [
  { pattern: /^\/tasks\/([^/]+)/, kind: 'task' },
  { pattern: /^\/discussions\/([^/]+)/, kind: 'discussion' },
  { pattern: /^\/documents\/([^/]+)/, kind: 'document' },
  { pattern: /^\/colleagues\/([^/]+)/, kind: 'colleague' },
];

export function matchEntityRoute(pathname: string): EntityRouteMatch | null {
  for (const entry of ENTITY_ROUTE_PATTERNS) {
    const match = entry.pattern.exec(pathname);
    if (match) {
      return { kind: entry.kind, id: decodeURIComponent(match[1]) };
    }
  }
  return null;
}

export function isEntityRoute(pathname: string): boolean {
  return matchEntityRoute(pathname) !== null;
}

/**
 * Deep link на сущность после загрузки заменяется адресом осмысленного
 * раздела; флаг в history state удерживает панель открытой при этой замене.
 */
export const ENTITY_KEEP_OPEN_STATE = 'entityKeepOpen';

export function hasEntityKeepOpen(location: { state: unknown }): boolean {
  const state = location.state as { entityKeepOpen?: unknown } | null;
  return Boolean(state && state.entityKeepOpen);
}
