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
import { cx } from '../ui/cx';
import { IconClose } from '../ui/icons';
import { IconButton } from './Button';

export type ToastTone = 'success' | 'info' | 'warning' | 'error' | 'neutral';

export interface ToastOptions {
  message: ReactNode;
  tone?: ToastTone;
  /**
   * Автоскрытие в мс; явное положительное значение имеет приоритет над
   * значением по тону. Ошибки без явного тайминга закрываются вручную.
   */
  timeout?: number;
}

/** Тайминги по умолчанию; `null` — тост исчезает только вручную. */
const DEFAULT_TONE_TIMEOUT: Record<ToastTone, number | null> = {
  success: 3000,
  info: 4000,
  warning: 6000,
  neutral: 2600,
  error: null,
};

interface ToastEntry {
  id: number;
  message: ReactNode;
  tone: ToastTone;
}

interface ToastContextValue {
  toast: (options: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({
  children,
  closeLabel = 'Закрыть уведомление',
}: {
  children: ReactNode;
  /** Доступное имя кнопки закрытия тоста (локализуется вызывающим). */
  closeLabel?: string;
}) {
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

  const toast = useCallback(
    (options: ToastOptions) => {
      const id = nextId.current;
      nextId.current += 1;
      const tone = options.tone ?? 'neutral';
      const fallback = DEFAULT_TONE_TIMEOUT[tone];
      const timeout =
        options.timeout !== undefined && options.timeout > 0
          ? options.timeout
          : fallback;
      setToasts((current) => [
        ...current,
        { id, message: options.message, tone },
      ]);
      if (timeout !== null) {
        timers.current.set(id, setTimeout(() => remove(id), timeout));
      }
    },
    [remove],
  );

  const value = useMemo<ToastContextValue>(() => ({ toast }), [toast]);

  // Размонтирование провайдера освобождает все оставшиеся таймеры.
  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach((timer) => clearTimeout(timer));
      pending.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="ds ds-toast-region" aria-live="polite">
        {toasts.map((entry) => (
          <div
            key={entry.id}
            role="status"
            className={cx('ds-toast', `ds-toast--${entry.tone}`)}
          >
            <div className="ds-toast-body">{entry.message}</div>
            <IconButton
              label={closeLabel}
              size="sm"
              onClick={() => remove(entry.id)}
            >
              <IconClose size={13} />
            </IconButton>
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
