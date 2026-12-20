/**
 * Точные денежные вычисления на строках (CR-07): стоимость приходит строкой
 * с фиксированной шкалой, складывается без float-артефактов, суммы
 * группируются по валютам — разные валюты не складываются.
 */

function splitDecimal(value: string): { sign: 1 | -1; int: string; frac: string } | null {
  const match = /^[+-]?(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const negative = value.trim().startsWith('-');
  return {
    sign: negative ? -1 : 1,
    int: match[1],
    frac: match[2] ?? '',
  };
}

/**
 * Сложение двух неотрицательных или противоположных по знаку десятичных
 * строк с произвольной шкалой. Результат — строка без экспоненты; шкала
 * результата равна максимальной шкале операндов.
 */
export function addMoneyStrings(a: string, b: string): string {
  const left = splitDecimal(a);
  const right = splitDecimal(b);
  if (!left || !right) {
    throw new Error(`invalid money value: ${a} / ${b}`);
  }
  const scale = Math.max(left.frac.length, right.frac.length);
  const pad = (part: { int: string; frac: string }) =>
    BigInt(part.int + part.frac.padEnd(scale, '0'));
  const leftScaled = pad(left) * BigInt(left.sign);
  const rightScaled = pad(right) * BigInt(right.sign);
  const sum = leftScaled + rightScaled;
  const negative = sum < 0n;
  const digits = (negative ? -sum : sum).toString().padStart(scale + 1, '0');
  const intPart = digits.slice(0, digits.length - scale) || '0';
  const fracPart = scale > 0 ? `.${digits.slice(digits.length - scale)}` : '';
  return `${negative ? '-' : ''}${intPart}${fracPart}`;
}

/** Разбирает денежную строку; null для отсутствующего или некорректного значения. */
export function parseMoney(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return splitDecimal(value) ? value : null;
}

export interface CurrencyTotal {
  currency: string;
  /** Точная строка суммы известных расходов в этой валюте. */
  total: string;
  /** Сколько прогонов вошли в сумму. */
  knownCount: number;
}

export interface ExpenseSummary {
  /** Суммы строго по валютам: разные валюты не складываются. */
  byCurrency: CurrencyTotal[];
  /** Прогонов без известной стоимости. */
  unknownCount: number;
  /** Есть ли вообще прогон с известной стоимостью. */
  hasKnown: boolean;
}

/**
 * Группирует стоимость прогонов по валютам. Прогон с неизвестной или
 * некорректной стоимостью учитывается как unknown, а не как ноль.
 */
export function summarizeExpenses(
  runs: Array<{ cost_amount: string | null; currency: string | null }>,
): ExpenseSummary {
  const totals = new Map<string, { total: string; knownCount: number }>();
  let unknownCount = 0;
  let hasKnown = false;
  runs.forEach((run) => {
    const value = parseMoney(run.cost_amount);
    if (value === null) {
      unknownCount += 1;
      return;
    }
    hasKnown = true;
    const currency = run.currency ?? '—';
    const current = totals.get(currency) ?? { total: '0', knownCount: 0 };
    current.total = addMoneyStrings(current.total, value);
    current.knownCount += 1;
    totals.set(currency, current);
  });
  return {
    byCurrency: Array.from(totals.entries()).map(([currency, entry]) => ({
      currency,
      total: entry.total,
      knownCount: entry.knownCount,
    })),
    unknownCount,
    hasKnown,
  };
}
