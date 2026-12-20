import { useCallback, useEffect, useRef, useState } from 'react';

export interface AsyncData<T> {
  data: T | null;
  loading: boolean;
  /** Raw caught error; pages map it to an honest message via describeApiError. */
  error: unknown;
  reload: () => void;
}

/**
 * Loads async data with explicit loading/ok/error states and a manual
 * reload. In-flight responses from a changed key (for example another
 * projectId) are ignored, so switching context never applies stale data.
 * No fake fallback data is produced.
 */
export function useAsyncData<T>(
  loader: () => Promise<T>,
  deps: unknown[],
): AsyncData<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const attempt = useRef(0);

  const run = useCallback(() => {
    attempt.current += 1;
    const current = attempt.current;
    setLoading(true);
    loader()
      .then((value) => {
        if (attempt.current !== current) {
          return;
        }
        setData(value);
        setError(null);
      })
      .catch((err: unknown) => {
        if (attempt.current !== current) {
          return;
        }
        setError(err);
      })
      .finally(() => {
        if (attempt.current !== current) {
          return;
        }
        setLoading(false);
      });
    // The caller-controlled dependency list replaces the loader identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    run();
  }, [run]);

  return { data, loading, error, reload: run };
}
