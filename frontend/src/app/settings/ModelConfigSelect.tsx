import type { ModelConfig } from '../../api/types';
import { useI18n } from '../../i18n';
import {
  MODEL_UNAVAILABLE_KEYS,
  isModelOptionAvailable,
  modelOptionLabel,
  type ModelOptionAvailability,
  type ModelUnavailableReason,
} from './modelAvailability';

export interface ModelConfigSelectProps {
  id: string;
  value: string;
  onChange: (configId: string) => void;
  configs: readonly ModelConfig[];
  availability: ReadonlyMap<string, ModelOptionAvailability>;
  required?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

/**
 * Единый выбор модели: показываются все настроенные модели, недоступные
 * заблокированы и подписаны причиной. Ничего не скрывается молча.
 */
export function ModelConfigSelect({
  id,
  value,
  onChange,
  configs,
  availability,
  required,
  disabled,
  ariaLabel,
}: ModelConfigSelectProps) {
  const { t } = useI18n();
  return (
    <select
      id={id}
      name={id}
      value={value}
      required={required}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(event) => onChange(event.target.value)}
    >
      {value === '' ? (
        <option value="" disabled>
          {t('colleagues.modelNoneAvailable')}
        </option>
      ) : null}
      {configs.map((config) => {
        const available = isModelOptionAvailable(availability, config.id);
        const reason: ModelUnavailableReason =
          availability.get(config.id)?.reason ?? 'providers_unavailable';
        return (
          <option
            key={config.id}
            value={config.id}
            disabled={!available}
            data-reason={available ? undefined : reason}
          >
            {modelOptionLabel(config, available ? null : t(MODEL_UNAVAILABLE_KEYS[reason]))}
          </option>
        );
      })}
    </select>
  );
}
