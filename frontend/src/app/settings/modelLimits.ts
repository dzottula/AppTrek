import type { ModelLimits } from '../../api/types';

/** Константы безопасности системы (§8): их не поднимаем из карточки модели. */
export const DEFAULT_SYSTEM_CONTEXT_LIMIT = 24000;
export const DEFAULT_CONTEXT_RESERVE = 512;

/** Деления бегунка «Размер контекста»; К = 1024. */
export const CONTEXT_STOPS: number[] = [
  8192,
  16384,
  32768,
  65536,
  131072,
  262144,
  524288,
  1048576,
];

export const CONTEXT_MIN = 1;
export const CONTEXT_MAX = 2000000;
export const MAX_OUTPUT_MIN = 1;
export const MAX_OUTPUT_MAX = 200000;

/**
 * Индекс ближайшего деления для значения вне шкалы: бегунок не показывает
 * «левые» числа, точное поле держит реальное значение. Никогда не меняет
 * само значение.
 */
export function nearestStop(value: number): number {
  let best = 0;
  let bestDistance = Infinity;
  CONTEXT_STOPS.forEach((stop, index) => {
    const distance = Math.abs(stop - value);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/** «8К» / «1М» — компактная подпись деления. */
export function stopLabel(value: number): string {
  if (value >= 1048576) {
    return `${value / 1048576}M`;
  }
  return `${value / 1024}K`;
}

/**
 * Действующие ограничения для предпросмотра в карточке, когда сервер ещё не
 * прислал `limits` (новая модель или сохранение ещё не нажато). Повторяет
 * серверную формулу из `gateway.limits_dict`: эффективный контекст — минимум
 * выбранного и системного лимита, бюджет промпта — за вычетом резерва.
 */
export function previewLimits(input: {
  declared: number | null;
  chosen: number;
  maxOutput: number | null;
  providerMaxOutput: number;
  colleagueMaxTokens: number | null;
  systemLimit?: number;
  reserve?: number;
}): ModelLimits {
  const system = input.systemLimit ?? DEFAULT_SYSTEM_CONTEXT_LIMIT;
  const reserve = input.reserve ?? DEFAULT_CONTEXT_RESERVE;
  const context = Math.min(input.chosen, system);
  const colleague = input.colleagueMaxTokens;
  const ceilings = [input.providerMaxOutput, context];
  if (input.maxOutput) {
    ceilings.push(input.maxOutput);
  }
  if (colleague) {
    ceilings.push(colleague);
  }
  return {
    declared: input.declared,
    chosen: input.chosen,
    system_limit: system,
    reserve,
    effective_context: context,
    effective_prompt: Math.max(0, context - reserve),
    limited_by: input.chosen <= system ? 'model' : 'policy',
    max_output: {
      model: input.maxOutput,
      provider: input.providerMaxOutput,
      colleague,
      effective: Math.max(1, Math.min(...ceilings)),
    },
  };
}
