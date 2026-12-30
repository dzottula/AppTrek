import { useCallback, useEffect, useRef } from 'react';

/**
 * Latest-wins защита от гонок асинхронных загрузок (CR-03).
 *
 * Scope (проект/задача) общий для всех «дорожек»: смена scope делает
 * устаревшими все попытки прежнего scope — ни загрузки, ни мутации прежнего
 * scope не пишут state. Попытки разных дорожек (например, загрузка задач и
 * загрузка участников) независимы и не отменяют друг друга.
 */
export function useScopeGuard() {
  const scopeRef = useRef<string | null>(null);
  const lanesRef = useRef<Map<string, number>>(new Map());

  // Уход компонента со своего scope (смена раздела/проекта, закрытие)
  // делает все его незавершённые ответы устаревшими: поздний ответ не
  // вызывает повторных чтений и не пишет в размонтированное дерево.
  useEffect(
    () => () => {
      scopeRef.current = null;
    },
    [],
  );

  /** Регистрирует попытку в дорожке и делает прежние попытки устаревшими. */
  const enter = useCallback((scope: string, lane = 'default') => {
    scopeRef.current = scope;
    const next = (lanesRef.current.get(lane) ?? 0) + 1;
    lanesRef.current.set(lane, next);
    return next;
  }, []);

  /** Попытка всё ещё последняя в своей дорожке и scope не менялся. */
  const isLive = useCallback(
    (scope: string, attempt: number, lane = 'default') =>
      lanesRef.current.get(lane) === attempt && scopeRef.current === scope,
    [],
  );

  /** Scope не менялся с начала операции; используется перед мутациями. */
  const scopeMatches = useCallback(
    (scope: string) => scopeRef.current === scope,
    [],
  );

  return { enter, isLive, scopeMatches };
}
