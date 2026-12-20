import { useEffect, useRef } from 'react';
import type { AppEvent } from '../api/types';
import { useAppEvent } from '../realtime/EventStreamProvider';

/**
 * Reloads data on matching SSE events with a cooldown, so a burst of events
 * triggers one refresh instead of spamming the API.
 */
export function useEventReload(
  reload: () => void,
  filter: (event: AppEvent) => boolean,
  cooldownMs = 1500,
): void {
  const lastRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useAppEvent(() => {
    const now = Date.now();
    if (now - lastRef.current < cooldownMs) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        lastRef.current = Date.now();
        reloadRef.current();
      }, cooldownMs);
      return;
    }
    lastRef.current = now;
    reloadRef.current();
  }, filter);

  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );
}
