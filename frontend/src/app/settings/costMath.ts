/**
 * Cost units of the model card (§7 «Тарифы»).
 *
 * The API stores a price per 1 000 tokens as a decimal string. The card lets
 * the owner type the price per 1 000 or per 1 000 000 tokens; the conversion
 * is exact and lossless: per-1M = per-1k × 1000, and a per-1k value has at
 * most 6 fractional digits, so the per-1M form has at most 3. Arithmetic runs
 * on BigInt scaled units, never on binary floats.
 */

export type PriceUnit = '1k' | '1M';

const DIGITS_1K = 6;
const DIGITS_1M = 3;

/** Plain decimal text: optional fraction dot, no exponent, no group signs. */
const DECIMAL_RE = /^\d+(\.\d+)?$/;

export function isDecimalText(value: string): boolean {
  return DECIMAL_RE.test(value.trim());
}

export function fractionDigits(value: string): number {
  const dot = value.indexOf('.');
  return dot === -1 ? 0 : value.length - dot - 1;
}

export function maxFractionDigits(unit: PriceUnit): number {
  return unit === '1k' ? DIGITS_1K : DIGITS_1M;
}

/** Parses a decimal string into (value × 10^digits) BigInt; null when not decimal. */
function scaled(value: string, digits: number): bigint | null {
  if (!isDecimalText(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (fractionDigits(trimmed) > digits) {
    return null;
  }
  const [whole, frac = ''] = trimmed.split('.');
  return BigInt(whole + frac.padEnd(digits, '0'));
}

function renderScaled(value: bigint, digits: number): string {
  const text = value.toString().padStart(digits + 1, '0');
  const whole = text.slice(0, text.length - digits);
  const frac = digits === 0 ? '' : text.slice(text.length - digits);
  const trimmed = frac.replace(/0+$/, '');
  return trimmed ? `${whole}.${trimmed}` : whole;
}

/** Server string (per 1k, up to 6 fractional digits) → text for the chosen unit. */
export function fromPer1k(per1k: string, unit: PriceUnit): string {
  // The scaled integer is the same for both units: a per-1k value has at most
  // 6 fractional digits and the per-1M form has at most 3 (a factor of 1000).
  const value = scaled(per1k, DIGITS_1K);
  if (value === null) {
    return per1k;
  }
  return renderScaled(value, unit === '1k' ? DIGITS_1K : DIGITS_1M);
}

/**
 * Text typed in the chosen unit → price per 1k as a plain decimal string, or
 * null when the text is empty or not exact in per-1k units (more than 6
 * digits per 1k, e.g. 0.0001 per 1M).
 */
export function toPer1k(text: string, unit: PriceUnit): string | null {
  const trimmed = text.trim();
  if (trimmed === '') {
    return null;
  }
  if (unit === '1k') {
    if (!isDecimalText(trimmed) || fractionDigits(trimmed) > DIGITS_1K) {
      return null;
    }
    return renderScaled(scaled(trimmed, DIGITS_1K)!, DIGITS_1K);
  }
  const value = scaled(trimmed, DIGITS_1M);
  if (value === null) {
    return null;
  }
  return renderScaled(value, DIGITS_1K);
}

/** Numeric value for the JSON body (null = unknown; 0 = explicitly free). */
export function per1kToNumber(per1k: string): number {
  return Number(per1k);
}

/** Decimal strings compare exactly as scaled integers. */
export function samePrice(a: string | null, b: string | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  const left = scaled(a, DIGITS_1K);
  const right = scaled(b, DIGITS_1K);
  if (left === null || right === null) {
    return a === b;
  }
  return left === right;
}

/** A stored zero price: the model is explicitly free, not "unknown". */
export function isZeroPrice(per1k: string | null | undefined): boolean {
  if (per1k === null || per1k === undefined) {
    return false;
  }
  const value = scaled(per1k, DIGITS_1K);
  return value !== null && value === 0n;
}
