import { useMemo, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import {
  ToastProvider as DsToastProvider,
  useToast as useDsToast,
  type ToastTone as DsToastTone,
} from '../ds/Toast';

export type ToastTone = 'success' | 'error' | 'warning' | 'info';

export interface ToastOptions {
  /** Визуальный акцент тоста. */
  tone?: ToastTone;
  /**
   * Автоскрытие в мс; явное значение важнее тайминга по тону: success 3000 /
   * info 4000 / warning 6000 / error — только вручную / без тона 2600.
   */
  timeout?: number;
}

/**
 * Слой совместимости: единственный провайдер уведомлений приложения —
 * ToastProvider дизайн-системы. Прежний вызов notify(text, options)
 * сохранён; второй провайдер не создаётся.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const { lang } = useI18n();
  const closeLabel = lang === 'ru' ? 'Закрыть уведомление' : 'Dismiss notification';
  return <DsToastProvider closeLabel={closeLabel}>{children}</DsToastProvider>;
}

export function useToast(): {
  notify: (text: ReactNode, options?: ToastOptions) => void;
} {
  const { toast } = useDsToast();
  return useMemo(
    () => ({
      notify: (text, options) =>
        toast({
          message: text,
          tone: options?.tone as DsToastTone | undefined,
          timeout: options?.timeout,
        }),
    }),
    [toast],
  );
}
