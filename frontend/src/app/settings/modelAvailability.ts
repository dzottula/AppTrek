import type { ModelConfig, ModelProvider } from '../../api/types';
import type { TranslationKey } from '../../i18n/ru';

export type ModelUnavailableReason =
  | 'model_disabled'
  | 'provider_missing'
  | 'provider_disabled'
  | 'consent_required'
  | 'account_not_connected'
  | 'providers_unavailable';

export interface ModelOptionAvailability {
  available: boolean;
  reason?: ModelUnavailableReason;
}

export const MODEL_UNAVAILABLE_KEYS: Record<
  ModelUnavailableReason,
  TranslationKey
> = {
  model_disabled: 'models.unavailable.model_disabled',
  provider_missing: 'models.unavailable.provider_missing',
  provider_disabled: 'models.unavailable.provider_disabled',
  consent_required: 'models.unavailable.consent_required',
  account_not_connected: 'models.unavailable.account_not_connected',
  providers_unavailable: 'models.unavailable.providers_unavailable',
};

/**
 * Доступность каждой настроенной модели для выбора коллеге. Список провайдеров,
 * не загрузившийся (null), блокирует модели с явной причиной, а не прячет их.
 */
export function modelOptionsAvailability(
  configs: readonly ModelConfig[],
  providers: ModelProvider[] | null,
): Map<string, ModelOptionAvailability> {
  const providerById = new Map(
    (providers ?? []).map((provider) => [provider.id, provider]),
  );
  const result = new Map<string, ModelOptionAvailability>();
  configs.forEach((config) => {
    let state: ModelOptionAvailability;
    if (!config.is_enabled) {
      state = { available: false, reason: 'model_disabled' };
    } else if (providers === null) {
      state = { available: false, reason: 'providers_unavailable' };
    } else {
      const provider = providerById.get(config.provider_id);
      if (!provider) {
        state = { available: false, reason: 'provider_missing' };
      } else if (!provider.is_enabled) {
        state = { available: false, reason: 'provider_disabled' };
      } else if (provider.kind === 'chatgpt_plan' && !provider.shared_consent) {
        state = { available: false, reason: 'consent_required' };
      } else if (
        provider.kind === 'chatgpt_plan' &&
        !provider.account_connected
      ) {
        state = { available: false, reason: 'account_not_connected' };
      } else {
        state = { available: true };
      }
    }
    result.set(config.id, state);
  });
  return result;
}

export function isModelOptionAvailable(
  availability: ReadonlyMap<string, ModelOptionAvailability>,
  configId: string,
): boolean {
  return availability.get(configId)?.available === true;
}

export function availableModelConfigs(
  configs: readonly ModelConfig[],
  availability: ReadonlyMap<string, ModelOptionAvailability>,
): ModelConfig[] {
  return configs.filter((config) => isModelOptionAvailable(availability, config.id));
}

/** По умолчанию подставляется только доступная модель. */
export function defaultModelId(
  configs: readonly ModelConfig[],
  availability: ReadonlyMap<string, ModelOptionAvailability>,
  preferred: string | null | undefined,
): string {
  if (preferred && isModelOptionAvailable(availability, preferred)) {
    return preferred;
  }
  return availableModelConfigs(configs, availability)[0]?.id ?? '';
}

export function modelOptionLabel(
  config: Pick<ModelConfig, 'display_name' | 'model_id'>,
  reason: string | null,
): string {
  const label = `${config.display_name} (${config.model_id})`;
  return reason ? `${label} — ${reason}` : label;
}
