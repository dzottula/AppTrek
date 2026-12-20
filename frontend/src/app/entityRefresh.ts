import { useEffect } from 'react';

/**
 * Локальный сигнал «сущность изменилась» между карточкой в контекстной панели
 * и списком на странице раздела. SSE остаётся основным каналом; событие нужно
 * для немедленной перечитки списка после успешной мутации в панели (в тестах
 * и при офлайне SSE его нет).
 */
const EVENT = 'apptrek:entity-refresh';

export type EntityRefreshKind = 'discussions' | 'documents';

export function notifyEntityRefresh(kind: EntityRefreshKind, projectId: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent(EVENT, { detail: { kind, projectId } }),
    );
  } catch {
    // Окружения без CustomEvent просто пропускают сигнал: REST-перезагрузка
    // по SSE останется доступной.
  }
}

export function useEntityRefresh(
  kind: EntityRefreshKind,
  projectId: string | null,
  onChanged: () => void,
): void {
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ kind: EntityRefreshKind; projectId?: string }>)
        .detail;
      if (!detail || detail.kind !== kind) {
        return;
      }
      if (projectId && detail.projectId && detail.projectId !== projectId) {
        return;
      }
      onChanged();
    };
    window.addEventListener(EVENT, handler);
    return () => window.removeEventListener(EVENT, handler);
  }, [kind, projectId, onChanged]);
}
