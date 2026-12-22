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
import { useI18n } from '../../i18n';
import { cx } from './cx';
import { IconClose } from './icons';

export type ToastTone = 'success' | 'error' | 'warning' | 'info';

export interface ToastOptions {
  /** Visual emphasis; each tone maps to a `toast-<tone>` class in app.css. */
  tone?: ToastTone;
  /**
   * Auto-hide delay in ms. Explicit values keep priority; by tone the defaults
   * are success 3000 / info 4000 / warning 6000 / error manual close only,
   * and a toast without tone hides after 2600 like the prototype.
   */
  timeout?: number;
}

/** Тайминги по умолчанию; `null` — тост исчезает только вручную. */
const DEFAULT_TONE_TIMEOUT: Record<ToastTone, number | null> = {
  success: 3000,
  info: 4000,
  warning: 6000,
  error: null,
};

/** Нейтральный тост (без tone) сохраняет прежнее поведение прототипа. */
const NEUTRAL_TIMEOUT = 2600;

interface ToastEntry {
  id: number;
  text: ReactNode;
  tone?: ToastTone;
}

interface ToastContextValue {
  notify: (text: ReactNode, options?: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const { lang } = useI18n();
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const remove = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const notify = useCallback(
    (text: ReactNode, options?: ToastOptions) => {
      const id = nextId.current;
      nextId.current += 1;
      const tone = options?.tone;
      const timeout =
        options?.timeout ??
        (tone ? DEFAULT_TONE_TIMEOUT[tone] : NEUTRAL_TIMEOUT);
      setToasts((current) => [
        ...current,
        { id, text, tone },
      ]);
      // Ошибки без явного тайминга исчезают только вручную.
      if (timeout !== null) {
        timers.current.set(
          id,
          setTimeout(() => remove(id), timeout),
        );
      }
    },
    [remove],
  );

  const value = useMemo<ToastContextValue>(() => ({ notify }), [notify]);

  // Размонтирование провайдера освобождает все оставшиеся таймеры.
  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach((timer) => clearTimeout(timer));
      pending.clear();
    };
  }, []);

  const closeLabel = lang === 'ru' ? 'Закрыть уведомление' : 'Dismiss notification';

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-region" aria-live="polite">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={cx('toast', toast.tone ? `toast-${toast.tone}` : undefined)}
            role="status"
          >
            <div className="toast-body">{toast.text}</div>
            <button
              type="button"
              className="toast-close"
              aria-label={closeLabel}
              onClick={() => remove(toast.id)}
            >
              <IconClose size={13} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}
