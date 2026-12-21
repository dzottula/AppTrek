import { describe, it, expect } from 'vitest';
import {
  COLLEAGUE_PORTRAITS,
  DASHA_PORTRAIT,
  portraitForColleague,
  portraitForParticipant,
  portraitIndexForKey,
} from './portraits';

describe('portraits', () => {
  it('gives the system secretary the permanent Dasha portrait', () => {
    expect(
      portraitForColleague({ id: 'c-secretary', role: 'system_secretary' }),
    ).toBe(DASHA_PORTRAIT);
    expect(
      portraitForColleague({
        id: 'c-secretary',
        role: 'system_secretary',
        participant_id: 'p-secretary',
        portrait_path: '/portraits/other.webp',
      }),
    ).toBe(DASHA_PORTRAIT);
  });

  it('assigns library portraits deterministically from the key', () => {
    const first = portraitForColleague({ id: 'colleague-42', role: 'developer' });
    const second = portraitForColleague({ id: 'colleague-42', role: 'developer' });
    expect(second).toBe(first);
    expect(COLLEAGUE_PORTRAITS).toContain(first);
  });

  it('prefers participant_id over id and stays consistent with participants', () => {
    const colleague = portraitForColleague({
      id: 'uuid-a',
      role: 'reviewer',
      participant_id: 'uuid-b',
    });
    expect(colleague).toBe(portraitForParticipant({ id: 'uuid-b', kind: 'ai' }));
  });

  it('leaves human participants without a portrait so monograms remain', () => {
    expect(portraitForParticipant({ id: 'u1', kind: 'human' })).toBeUndefined();
    expect(portraitForParticipant({ id: 'u1', kind: 'ai' })).toBe(
      COLLEAGUE_PORTRAITS[portraitIndexForKey('u1')],
    );
  });

  it('accepts only local absolute portrait_path values', () => {
    expect(
      portraitForColleague({
        id: 'x',
        role: 'developer',
        portrait_path: '/portraits/custom.webp',
      }),
    ).toBe('/portraits/custom.webp');

    const fallback = portraitForColleague({ id: 'x', role: 'developer' });
    expect(
      portraitForColleague({ id: 'x', role: 'developer', portrait_path: '//evil' }),
    ).toBe(fallback);
    expect(
      portraitForColleague({
        id: 'x',
        role: 'developer',
        portrait_path: 'https://evil.example/p.webp',
      }),
    ).toBe(fallback);
    expect(
      portraitForColleague({ id: 'x', role: 'developer', portrait_path: '' }),
    ).toBe(fallback);
    expect(
      portraitForColleague({ id: 'x', role: 'developer', portrait_path: null }),
    ).toBe(fallback);
    expect(
      portraitForColleague({
        id: 'x',
        role: 'developer',
        participant_id: 'uuid-b',
        portrait_path: null,
      }),
    ).toBe(portraitForParticipant({ id: 'uuid-b', kind: 'ai' }));
  });

  it('ships 19 unique library portraits plus the Dasha portrait', () => {
    expect(COLLEAGUE_PORTRAITS).toHaveLength(19);
    expect(new Set(COLLEAGUE_PORTRAITS).size).toBe(19);
    expect(COLLEAGUE_PORTRAITS).not.toContain(DASHA_PORTRAIT);
  });

  it('maps any key into the library bounds', () => {
    const keys = ['a', 'uuid-b', 'very-long-key-'.repeat(20), '', 'Да-ша'];
    for (const key of keys) {
      const index = portraitIndexForKey(key);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(COLLEAGUE_PORTRAITS.length);
    }
    expect(portraitIndexForKey('uuid-b')).toBe(portraitIndexForKey('uuid-b'));
  });
});
