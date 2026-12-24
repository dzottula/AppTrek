import type { ModelConfig, ModelProvider, ModelConfigCheckResult, ModelProviderTestResult } from '../../api/types';

export type ProviderTestMap = Record<string, ModelProviderTestResult>;
export type PillTone = '' | 'good' | 'bad' | 'wait';

export function StatusPill({ tone, label }: { tone: PillTone; label: string }) {
  return (
    <span className={`pm-status-pill ${tone}`}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

/** Пилюля провайдера: отключён → тест в сессии → не проверен. */
export function providerStatus(
  provider: Pick<ModelProvider, 'id' | 'is_enabled'>,
  tests: ProviderTestMap,
): [PillTone, 'models.stateDisabled' | 'models.stateAvailable' | 'models.stateNoConnection' | 'models.stateNotChecked'] {
  if (!provider.is_enabled) {
    return ['', 'models.stateDisabled'];
  }
  const result = tests[provider.id];
  if (result?.ok) {
    return ['good', 'models.stateAvailable'];
  }
  if (result && !result.ok) {
    return ['bad', 'models.stateNoConnection'];
  }
  return ['wait', 'models.stateNotChecked'];
}

export type ModelStatusKey =
  | 'models.stateChecked'
  | 'models.stateCallError'
  | 'models.stateInactive'
  | 'models.stateProviderOff'
  | 'models.stateActive';

export type AvailabilityKey =
  | 'models.availOk'
  | 'models.availError'
  | 'models.availNotChecked';

export type AvailabilityMap = Record<string, ModelConfigCheckResult>;

/**
 * «Доступность» — только результат проверки сохранённой конфигурации (§7).
 * Активность остаётся отдельным столбцом и на доступность не влияет:
 * выключенная модель с успешной проверкой остаётся «Проверена».
 */
export function modelAvailability(
  config: Pick<ModelConfig, 'id'>,
  results: AvailabilityMap,
): [PillTone, AvailabilityKey] {
  const result = results[config.id];
  if (!result) {
    return ['wait', 'models.availNotChecked'];
  }
  if (result.ok) {
    return ['good', 'models.availOk'];
  }
  return ['bad', 'models.availError'];
}

/**
 * Прежний общий статус модели (пилюля в заголовке карточки): текущее
 * отключение важнее прежнего результата проверки.
 */
export function modelStatus(
  config: Pick<ModelConfig, 'id' | 'is_enabled'>,
  providerEnabled: boolean,
  tests: ProviderTestMap,
): [PillTone, ModelStatusKey] {
  if (!config.is_enabled) {
    return ['', 'models.stateInactive'];
  }
  if (!providerEnabled) {
    return ['wait', 'models.stateProviderOff'];
  }
  const result = tests[config.id];
  if (result?.ok) {
    return ['good', 'models.stateChecked'];
  }
  if (result && !result.ok) {
    return ['bad', 'models.stateCallError'];
  }
  return ['wait', 'models.stateActive'];
}

/** Модель активна для новых вызовов только вместе со своим провайдером. */
export function isModelActive(
  config: Pick<ModelConfig, 'is_enabled'>,
  providerEnabled: boolean,
): boolean {
  return config.is_enabled && providerEnabled;
}

export function isValidBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
