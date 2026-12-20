import { describe, it, expect } from 'vitest';
import {
  addMoneyStrings,
  parseMoney,
  summarizeExpenses,
} from './money';
import { makeRun } from '../test-utils';

describe('addMoneyStrings (точные деньги, CR-07)', () => {
  it('adds without float artifacts', () => {
    expect(addMoneyStrings('0.1', '0.2')).toBe('0.3');
    expect(addMoneyStrings('0.300000', '0.250000')).toBe('0.550000');
    expect(
      addMoneyStrings(addMoneyStrings('0', '0.100000'), '0.200000'),
    ).toBe('0.300000');
  });

  it('aligns different scales', () => {
    expect(addMoneyStrings('1.5', '0.25')).toBe('1.75');
    expect(addMoneyStrings('2', '0.000001')).toBe('2.000001');
  });

  it('keeps large sums exact', () => {
    expect(addMoneyStrings('99999999.999999', '0.000001')).toBe(
      '100000000.000000',
    );
  });

  it('handles negative values', () => {
    expect(addMoneyStrings('10.000000', '-3.500000')).toBe('6.500000');
    expect(addMoneyStrings('-1.5', '1.5')).toBe('0.0');
  });

  it('rejects malformed input', () => {
    expect(() => addMoneyStrings('1,5', '1')).toThrow();
    expect(() => addMoneyStrings('abc', '1')).toThrow();
  });
});

describe('parseMoney', () => {
  it('accepts decimal strings and rejects the rest', () => {
    expect(parseMoney('12.500000')).toBe('12.500000');
    expect(parseMoney('0')).toBe('0');
    expect(parseMoney(null)).toBeNull();
    expect(parseMoney(undefined)).toBeNull();
    expect(parseMoney('1e5')).toBeNull();
    expect(parseMoney('not-a-number')).toBeNull();
  });
});

describe('summarizeExpenses (группировка по валютам, CR-07)', () => {
  it('groups totals per currency and never mixes them', () => {
    const summary = summarizeExpenses([
      makeRun({ cost_amount: '1.500000', currency: 'USD' }),
      makeRun({ cost_amount: '0.250000', currency: 'USD' }),
      makeRun({ cost_amount: '10.000000', currency: 'EUR' }),
    ]);
    expect(summary.hasKnown).toBe(true);
    expect(summary.unknownCount).toBe(0);
    const usd = summary.byCurrency.find((e) => e.currency === 'USD');
    const eur = summary.byCurrency.find((e) => e.currency === 'EUR');
    expect(usd?.total).toBe('1.750000');
    expect(usd?.knownCount).toBe(2);
    expect(eur?.total).toBe('10.000000');
    // Итог по USD не «9.75» и не «11.75»: валюты не складываются.
    expect(summary.byCurrency).toHaveLength(2);
  });

  it('counts unknown costs instead of turning them into zero', () => {
    const summary = summarizeExpenses([
      makeRun({ cost_amount: null }),
      makeRun({ cost_amount: undefined as unknown as null }),
      makeRun({ cost_amount: 'bad', currency: 'USD' }),
    ]);
    expect(summary.hasKnown).toBe(false);
    expect(summary.unknownCount).toBe(3);
    expect(summary.byCurrency).toEqual([]);
  });

  it('groups missing currency honestly as a dash bucket', () => {
    const summary = summarizeExpenses([
      makeRun({ cost_amount: '2.000000', currency: null }),
    ]);
    expect(summary.hasKnown).toBe(true);
    expect(summary.byCurrency[0]?.currency).toBe('—');
    expect(summary.byCurrency[0]?.total).toBe('2.000000');
  });
});
