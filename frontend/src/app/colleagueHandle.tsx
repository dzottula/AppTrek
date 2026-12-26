import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  apiReasonCode,
  describeApiError,
  handleSuggestionOf,
} from '../api/errors';
import type { ColleagueHandleAvailability } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Button } from '../shared/ui';

export const HANDLE_PATTERN = /^[a-z0-9_.-]{3,32}$/;
const HANDLE_CHECK_DELAY_MS = 350;

export interface HandleCheck {
  handle: string;
  checking: boolean;
  available: boolean;
  reason_code: string | null;
  suggestion: string | null;
  error: string | null;
}

/** Серверный отказ сохранения, относящийся к handle (409). */
export interface HandleServerError {
  message: string;
  suggestion: string | null;
}

/**
 * Ранняя проверка handle через GET /colleagues/handle-availability: запрос
 * уходит после паузы во вводе, устаревшие ответы игнорируются. Окончательный
 * ответ всё равно даёт сервер при сохранении.
 */
export function useHandleCheck(enabled: boolean) {
  const client = useApiClient();
  const { t } = useI18n();
  const [check, setCheck] = useState<HandleCheck | null>(null);
  const timer = useRef<number | null>(null);
  const attempt = useRef(0);
  const pending = useRef<string | null>(null);
  const settled = useRef<{ handle: string; failed: boolean } | null>(null);

  const run = useCallback(
    (raw: string) => {
      const handle = raw.trim();
      // Немедленная проверка (blur, «Подставить») заменяет отложенную.
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      if (!enabled || !HANDLE_PATTERN.test(handle)) {
        attempt.current += 1;
        settled.current = null;
        setCheck(null);
        return;
      }
      // Уже проверенный handle не перезапрашивается: показанный результат
      // (например, кнопка «Подставить») не пропадает при потере фокуса полем.
      if (
        pending.current === handle ||
        (settled.current?.handle === handle && !settled.current.failed)
      ) {
        return;
      }
      pending.current = handle;
      const current = ++attempt.current;
      setCheck({
        handle,
        checking: true,
        available: false,
        reason_code: null,
        suggestion: null,
        error: null,
      });
      void Promise.resolve()
        .then(() => client.checkColleagueHandle(handle))
        .then((result: ColleagueHandleAvailability) => {
          if (attempt.current !== current) {
            return;
          }
          pending.current = null;
          settled.current = { handle, failed: false };
          setCheck({
            handle,
            checking: false,
            available: result.available === true,
            reason_code: result.reason_code ?? null,
            suggestion: result.suggestion ?? null,
            error: null,
          });
        })
        .catch((err: unknown) => {
          if (attempt.current !== current) {
            return;
          }
          pending.current = null;
          settled.current = { handle, failed: true };
          setCheck({
            handle,
            checking: false,
            available: false,
            reason_code: null,
            suggestion: null,
            error: describeApiError(err, t).message,
          });
        });
    },
    [client, enabled, t],
  );

  const schedule = useCallback(
    (raw: string) => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
      }
      timer.current = window.setTimeout(() => {
        timer.current = null;
        run(raw);
      }, HANDLE_CHECK_DELAY_MS);
    },
    [run],
  );

  const reset = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    attempt.current += 1;
    pending.current = null;
    settled.current = null;
    setCheck(null);
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
      }
    },
    [],
  );

  return useMemo(() => ({ check, schedule, run, reset }), [check, schedule, run, reset]);
}

/** Ошибка сохранения о handle: текст для поля и свободная подсказка. */
export function describeHandleError(
  error: unknown,
  attempted: string,
  t: (key: TranslationKey) => string,
): HandleServerError | null {
  const code = apiReasonCode(error);
  if (code !== 'handle_taken' && code !== 'handle_reserved') {
    return null;
  }
  return {
    message: describeApiError(error, t).message,
    suggestion:
      code === 'handle_taken' ? handleSuggestionOf(error, attempted) : null,
  };
}

function conflictMessage(
  reasonCode: string | null,
  t: (key: TranslationKey) => string,
): string {
  if (reasonCode === 'handle_taken') {
    return t('error.handle_taken');
  }
  if (reasonCode === 'handle_reserved') {
    return t('error.handle_reserved');
  }
  return String(reasonCode ?? '');
}

function suggestionNote(
  suggestion: string,
  onApply: (handle: string) => void,
  t: (key: TranslationKey) => string,
): ReactNode {
  return (
    <>
      {' '}
      {t('colleagues.handleSuggestion')}: <strong>{suggestion}</strong>{' '}
      <Button
        variant="ghost"
        type="button"
        data-testid="handle-apply-suggestion"
        onClick={() => onApply(suggestion)}
      >
        {t('colleagues.handleApply')}
      </Button>
    </>
  );
}

/** Сообщения под полем handle: конфликт — ошибка у поля, остальное — подсказка. */
export function handleFieldNotes({
  check,
  serverError,
  onApply,
  t,
}: {
  check: HandleCheck | null;
  serverError: HandleServerError | null;
  onApply: (handle: string) => void;
  t: (key: TranslationKey) => string;
}): { error: ReactNode; hint: ReactNode } {
  if (serverError) {
    return {
      error: (
        <span data-testid="handle-server-error">
          {serverError.message}
          {serverError.suggestion
            ? suggestionNote(serverError.suggestion, onApply, t)
            : null}
        </span>
      ),
      hint: null,
    };
  }
  if (!check) {
    return { error: null, hint: null };
  }
  if (check.checking) {
    return {
      error: null,
      hint: <span data-testid="handle-note">{t('colleagues.handleChecking')}</span>,
    };
  }
  if (check.error) {
    return {
      error: null,
      hint: (
        <span data-testid="handle-note">
          {t('colleagues.handleCheckFailed')} ({check.error})
        </span>
      ),
    };
  }
  if (check.available) {
    return {
      error: null,
      hint: <span data-testid="handle-note">{t('colleagues.handleAvailable')}</span>,
    };
  }
  return {
    error: (
      <span data-testid="handle-conflict">
        {conflictMessage(check.reason_code, t)}
        {check.suggestion ? suggestionNote(check.suggestion, onApply, t) : null}
      </span>
    ),
    hint: null,
  };
}
