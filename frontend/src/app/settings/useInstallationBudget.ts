import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type { ModelBudget } from '../../api/types';
import type { TranslationKey } from '../../i18n/ru';

export type BudgetPhase = 'idle' | 'loading' | 'ready' | 'error' | 'denied';

export type Translation = (key: TranslationKey) => string;

/** Non-negative decimal; the installation budget may legitimately be 0. */
export function installationLimitIsValid(value: string): boolean {
  return /^\d+([.,]\d+)?$/.test(value.trim());
}

export interface InstallationBudget {
  phase: BudgetPhase;
  budget: ModelBudget | null;
  limitInput: string;
  setLimitInput: (value: string) => void;
  dirty: boolean;
  limitValid: boolean;
  saving: boolean;
  savedNote: boolean;
  saveError: string | null;
  save: () => void;
  cancel: () => void;
  reload: () => void;
}

/**
 * Installation budget state shared by the settings page and its sticky
 * action bar. Success is recorded only after the server response arrives;
 * "Cancel" reverts the draft to the API values. Data is loaded only when
 * the section is actually enabled (never fires for non-admins).
 */
export function useInstallationBudget(
  client: AppTrekApiClient,
  t: Translation,
  enabled: boolean,
): InstallationBudget {
  const [budget, setBudget] = useState<ModelBudget | null>(null);
  const [phase, setPhase] = useState<BudgetPhase>('idle');
  const [limitInput, setLimitInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  const apply = useCallback((value: ModelBudget | null) => {
    setBudget(value);
    setLimitInput(value?.limit_amount ?? '');
    setSaveError(null);
    setSavedNote(false);
  }, []);

  const load = useCallback(async () => {
    if (!enabled) {
      return;
    }
    setPhase('loading');
    try {
      const value = await client.getInstallationBudget();
      apply(value);
      setPhase('ready');
    } catch (err) {
      const described = describeApiError(err, t);
      setBudget(null);
      setLimitInput('');
      setPhase(
        described.code === 'http_403' || described.code === 'insufficient_role'
          ? 'denied'
          : 'error',
      );
    }
  }, [apply, client, enabled, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async () => {
    if (phase !== 'ready' || !installationLimitIsValid(limitInput) || saving) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSavedNote(false);
    try {
      const updated = await client.putInstallationBudget({
        limit_amount: Number(limitInput.replace(',', '.')),
        currency: budget?.currency ?? 'USD',
      });
      // Success only after the server confirms it.
      apply(updated);
      setSavedNote(true);
    } catch (err) {
      setSaveError(describeApiError(err, t).message);
    } finally {
      setSaving(false);
    }
  }, [apply, budget, client, limitInput, phase, saving, t]);

  const dirty = useMemo(() => {
    if (!installationLimitIsValid(limitInput)) {
      return false;
    }
    return (
      !budget || Number(limitInput.replace(',', '.')) !== Number(budget.limit_amount)
    );
  }, [budget, limitInput]);

  const cancel = useCallback(() => apply(budget), [apply, budget]);

  return {
    phase,
    budget,
    limitInput,
    setLimitInput,
    dirty,
    limitValid: installationLimitIsValid(limitInput),
    saving,
    savedNote,
    saveError,
    save: () => void save(),
    cancel,
    reload: () => void load(),
  };
}
