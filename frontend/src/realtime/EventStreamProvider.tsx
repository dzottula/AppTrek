import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { eventStreamUrl } from '../api/client';
import type { AppEvent } from '../api/types';

export type StreamStatus = 'connecting' | 'online' | 'reconnecting' | 'offline';

type Listener = (event: AppEvent) => void;

interface EventStreamValue {
  status: StreamStatus;
  lastEventId: number | null;
  subscribe: (listener: Listener) => () => void;
}

const EVENT_TYPES = [
  'admin.resumed',
  'admin.stopped',
  'discussion.created',
  'message.created',
  'management.channel_changed',
  'secretary.channel_changed',
  'project.management_changed',
  'proposal.created',
  'proposal.decided',
  'task.command',
  'task.created',
  'task.structure_changed',
  'task.links_changed',
  'task.team_changed',
  'task.submission_created',
  'task.review_created',
  'direction.created',
  'direction.changed',
  'assignment.claimed',
  'assignment.work_started',
  'assignment.blocker',
  'assignment.blocker.resolved',
  'vote.cast',
  'vote.removed',
];

const EventStreamContext = createContext<EventStreamValue | null>(null);

export function EventStreamProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [lastEventId, setLastEventId] = useState<number | null>(null);
  const listeners = useRef(new Set<Listener>());

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      setStatus('offline');
      return;
    }

    // SSE is a best-effort window: the server refuses a cursor that fell out of
    // the window with 409. EventSource cannot read that status and would retry
    // the same stale cursor forever, so on any error we drop the connection and
    // open a fresh one without a cursor. Consumers re-read state over REST;
    // REST remains the source of truth.
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let opened = false;

    const handle = (raw: Event) => {
      const message = raw as MessageEvent<string>;
      let parsed: AppEvent;
      try {
        parsed = JSON.parse(message.data) as AppEvent;
      } catch {
        return;
      }
      if (typeof parsed.id === 'number') {
        setLastEventId(parsed.id);
      }
      listeners.current.forEach((listener) => listener(parsed));
    };

    const connect = () => {
      if (closed) {
        return;
      }
      source = new EventSource(eventStreamUrl(), {
        withCredentials: true,
      });
      source.onopen = () => {
        opened = true;
        setStatus('online');
      };
      source.onerror = () => {
        setStatus(opened ? 'reconnecting' : 'offline');
        source?.close();
        source = null;
        if (!closed) {
          timer = setTimeout(connect, 1000);
        }
      };
      EVENT_TYPES.forEach((type) =>
        source?.addEventListener(type, handle as EventListener),
      );
    };

    connect();

    return () => {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      source?.close();
    };
  }, []);

  const value = useMemo<EventStreamValue>(
    () => ({ status, lastEventId, subscribe }),
    [status, lastEventId, subscribe],
  );

  return (
    <EventStreamContext.Provider value={value}>
      {children}
    </EventStreamContext.Provider>
  );
}

export function useEventStream(): EventStreamValue {
  const value = useContext(EventStreamContext);
  if (!value) {
    throw new Error('useEventStream must be used within EventStreamProvider');
  }
  return value;
}

/** Management events are hints. A reconnect always refreshes protected REST state. */
export function useManagementUpdates(projectId: string, refresh: () => void): void {
  const stream = useContext(EventStreamContext);
  const callback = useRef(refresh);
  callback.current = refresh;
  const subscribe = stream?.subscribe;
  const status = stream?.status;
  useEffect(() => subscribe?.(event => {
    if (event.project_id === projectId && (
      event.type === 'management.channel_changed' || event.type === 'project.management_changed'
    )) callback.current();
  }), [subscribe, projectId]);
  useEffect(() => {
    if (status === 'online') callback.current();
  }, [status, projectId]);
}

/**
 * KNOW-04: события канала Даши (`secretary.channel_changed`) — подсказка
 * перечитать канал по REST: ход начался, Даша ответила или ход заблокирован.
 */
export function useSecretaryUpdates(projectId: string, refresh: () => void): void {
  const stream = useContext(EventStreamContext);
  const callback = useRef(refresh);
  callback.current = refresh;
  const subscribe = stream?.subscribe;
  const status = stream?.status;
  useEffect(() => subscribe?.(event => {
    if (event.project_id === projectId && event.type === 'secretary.channel_changed') {
      callback.current();
    }
  }), [subscribe, projectId]);
  useEffect(() => {
    if (status === 'online') callback.current();
  }, [status, projectId]);
}

export function useAppEvent(
  handler: Listener,
  filter?: (event: AppEvent) => boolean,
): void {
  const { subscribe } = useEventStream();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const filterRef = useRef(filter);
  filterRef.current = filter;

  useEffect(
    () =>
      subscribe((event) => {
        if (!filterRef.current || filterRef.current(event)) {
          handlerRef.current(event);
        }
      }),
    [subscribe],
  );
}
