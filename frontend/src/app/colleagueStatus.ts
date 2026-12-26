import { useEffect, useMemo, useState } from 'react';
import type { Colleague, ColleagueStatus } from '../api/types';
import type { TranslationKey } from '../i18n/ru';
import { useI18n } from '../i18n';
import { useApiClient } from '../auth/AuthProvider';

export const COLLEAGUE_STATUS_KEY: Record<ColleagueStatus, TranslationKey> = {
  active: 'colleagues.status.active',
  disabled: 'colleagues.status.disabled',
  archived: 'colleagues.status.archived',
};

/** Три состояния коллеги: отключён и архивный — разные статусы. */
export function colleagueStatusLabel(
  status: ColleagueStatus,
  t: (key: TranslationKey) => string,
): string {
  const key = COLLEAGUE_STATUS_KEY[status];
  return key ? t(key) : String(status);
}

/** Работать и получать назначения может только активный коллега. */
export function colleagueCanWork(colleague: Colleague): boolean {
  return colleague.status === 'active';
}

/**
 * participant_id → причина недоступности для коллег, которых нельзя
 * назначать исполнителем (отключённые и архивные).
 */
export function unavailableColleagues(
  colleagues: Colleague[] | null,
  t: (key: TranslationKey) => string,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  (colleagues ?? []).forEach((colleague) => {
    if (!colleagueCanWork(colleague) && colleague.participant_id) {
      map.set(colleague.participant_id, colleagueStatusLabel(colleague.status, t));
    }
  });
  return map;
}

const EMPTY: ReadonlyMap<string, string> = new Map();

/**
 * Недоступных коллег загружают формы назначения (состав задачи): отказ
 * каталога оставляет карту пустой — окончательную проверку делает сервер.
 */
export function useUnavailableColleagues(): ReadonlyMap<string, string> {
  const client = useApiClient();
  const { t } = useI18n();
  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => client.listColleagues())
      .then((list: Colleague[]) => {
        if (active) {
          setColleagues(Array.isArray(list) ? list : null);
        }
      })
      .catch(() => {
        if (active) {
          setColleagues(null);
        }
      });
    return () => {
      active = false;
    };
  }, [client]);

  return useMemo(
    () => (colleagues === null ? EMPTY : unavailableColleagues(colleagues, t)),
    [colleagues, t],
  );
}
