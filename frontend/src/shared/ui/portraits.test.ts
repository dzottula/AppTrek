import { describe, it, expect } from 'vitest';
import {
  COLLEAGUE_PORTRAITS,
  DASHA_PORTRAIT,
  FEMALE_PORTRAITS,
  MALE_PORTRAITS,
  buildColleagueIndex,
  colleagueByParticipantId,
  portraitForColleague,
  portraitForNewColleague,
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

  it('gives the AI participant of the system secretary the Dasha portrait', () => {
    const colleagues = [
      { id: 'c-dasha', role: 'system_secretary' as const, participant_id: 'p1' },
    ];
    expect(portraitForParticipant({ id: 'p1', kind: 'ai' }, colleagues)).toBe(
      DASHA_PORTRAIT,
    );
    expect(
      portraitForParticipant({ id: 'p1', kind: 'ai' }, buildColleagueIndex(colleagues)),
    ).toBe(DASHA_PORTRAIT);
  });

  it('shows the same portrait for an AI colleague and its participant', () => {
    const colleague = {
      id: 'c-7',
      role: 'developer' as const,
      participant_id: 'p-7',
      portrait_path: '/portraits/custom.webp',
    };
    const colleagues = [colleague];
    expect(portraitForParticipant({ id: 'p-7', kind: 'ai' }, colleagues)).toBe(
      portraitForColleague(colleague),
    );
    // portrait_path имеет приоритет и над резервным хэшем участника.
    expect(
      portraitForParticipant({ id: 'p-7', kind: 'ai' }, colleagues),
    ).toBe('/portraits/custom.webp');
    expect(
      portraitForParticipant({ id: 'p-7', kind: 'ai' }, buildColleagueIndex(colleagues)),
    ).toBe('/portraits/custom.webp');
  });

  it('falls back to the deterministic library hash for orphan participants', () => {
    const colleagues = [
      { id: 'c-other', role: 'reviewer' as const, participant_id: 'p-other' },
    ];
    const expected = COLLEAGUE_PORTRAITS[portraitIndexForKey('p-orphan')];
    expect(portraitForParticipant({ id: 'p-orphan', kind: 'ai' })).toBe(expected);
    expect(portraitForParticipant({ id: 'p-orphan', kind: 'ai' }, colleagues)).toBe(
      expected,
    );
    expect(portraitForParticipant({ id: 'p-orphan', kind: 'ai' })).toBe(
      portraitForParticipant({ id: 'p-orphan', kind: 'ai' }),
    );
  });

  it('keeps humans as monograms even when colleagues are in context', () => {
    const colleagues = [
      { id: 'c-dasha', role: 'system_secretary' as const, participant_id: 'u1' },
    ];
    expect(portraitForParticipant({ id: 'u1', kind: 'human' }, colleagues)).toBeUndefined();
    expect(
      portraitForParticipant(
        { id: 'u1', kind: 'human' },
        buildColleagueIndex(colleagues),
      ),
    ).toBeUndefined();
  });

  it('resolves identity by identifiers only, never by name', () => {
    // Смена display_name не влияет: портрет определяется participant_id.
    const before = portraitForParticipant(
      { id: 'p9', kind: 'ai' },
      [{ id: 'c9', role: 'developer', participant_id: 'p9' }],
    );
    const after = portraitForParticipant(
      { id: 'p9', kind: 'ai' },
      [{ id: 'c9', role: 'developer', participant_id: 'p9' }],
    );
    expect(after).toBe(before);
    // Коллега-однофамилец без совпадающего participant_id не мешает резерву.
    expect(
      portraitForParticipant({ id: 'p9', kind: 'ai' }, [
        { id: 'c-x', role: 'developer', participant_id: 'p-other' },
      ]),
    ).toBe(COLLEAGUE_PORTRAITS[portraitIndexForKey('p9')]);
  });

  it('finds colleagues by participant id and indexes them once', () => {
    const colleagues = [
      { id: 'c-a', role: 'developer' as const, participant_id: 'pa' },
      { id: 'c-b', role: 'reviewer' as const, participant_id: null },
    ];
    expect(colleagueByParticipantId(colleagues, 'pa')).toBe(colleagues[0]);
    expect(colleagueByParticipantId(colleagues, 'missing')).toBeUndefined();
    const index = buildColleagueIndex(colleagues);
    expect(index.get('pa')).toBe(colleagues[0]);
    expect(index.has('missing')).toBe(false);
    // Участник без participant_id в индекс не попадает.
    expect(index.size).toBe(1);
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
    // Стабильные URL из public/: сохранённый в БД portrait_path не зависит
    // от Vite-хэшей и переживает пересборку.
    expect(DASHA_PORTRAIT).toBe('/portraits/dasha.webp');
    expect(COLLEAGUE_PORTRAITS).toHaveLength(19);
    expect(COLLEAGUE_PORTRAITS[0]).toBe('/portraits/p01.webp');
    expect(COLLEAGUE_PORTRAITS[18]).toBe('/portraits/p19.webp');
    for (let i = 0; i < COLLEAGUE_PORTRAITS.length; i += 1) {
      expect(COLLEAGUE_PORTRAITS[i]).toBe(`/portraits/p${String(i + 1).padStart(2, '0')}.webp`);
    }
    expect(new Set(COLLEAGUE_PORTRAITS).size).toBe(19);
    expect(COLLEAGUE_PORTRAITS).not.toContain(DASHA_PORTRAIT);
  });

  it('picks a deterministic library portrait for a new colleague', () => {
    const first = portraitForNewColleague('@nova');
    const second = portraitForNewColleague('@nova');
    expect(second).toBe(first);
    expect(COLLEAGUE_PORTRAITS).toContain(first);
    expect(first).not.toBe(DASHA_PORTRAIT);
    // Ключ совпадает с формулой библиотеки: предпросмотр и сохранение согласованы.
    expect(portraitForNewColleague('k')).toBe(
      COLLEAGUE_PORTRAITS[portraitIndexForKey('k')],
    );
  });

  it('splits the library by gender: 10 female and 9 male portraits', () => {
    // Порядок и состав половин зафиксированы по самим изображениям (UX-01.3).
    expect(FEMALE_PORTRAITS).toHaveLength(10);
    expect(FEMALE_PORTRAITS).toEqual([
      '/portraits/p01.webp', '/portraits/p03.webp', '/portraits/p04.webp', '/portraits/p05.webp',
      '/portraits/p07.webp', '/portraits/p10.webp', '/portraits/p13.webp', '/portraits/p14.webp',
      '/portraits/p17.webp', '/portraits/p19.webp',
    ]);
    expect(MALE_PORTRAITS).toHaveLength(9);
    expect(MALE_PORTRAITS).toEqual([
      '/portraits/p02.webp', '/portraits/p06.webp', '/portraits/p08.webp', '/portraits/p09.webp',
      '/portraits/p11.webp', '/portraits/p12.webp', '/portraits/p15.webp', '/portraits/p16.webp',
      '/portraits/p18.webp',
    ]);
    // Обе половины — подмножества библиотеки без пересечений; объединение — все 19.
    for (const portrait of FEMALE_PORTRAITS) {
      expect(COLLEAGUE_PORTRAITS).toContain(portrait);
    }
    for (const portrait of MALE_PORTRAITS) {
      expect(COLLEAGUE_PORTRAITS).toContain(portrait);
    }
    for (const portrait of FEMALE_PORTRAITS) {
      expect(MALE_PORTRAITS).not.toContain(portrait);
    }
    for (const portrait of MALE_PORTRAITS) {
      expect(FEMALE_PORTRAITS).not.toContain(portrait);
    }
    expect(
      [...FEMALE_PORTRAITS, ...MALE_PORTRAITS].sort(),
    ).toEqual([...COLLEAGUE_PORTRAITS].sort());
    // Даша — постоянный портрет системного секретаря, вне разбиения.
    expect(FEMALE_PORTRAITS).not.toContain(DASHA_PORTRAIT);
    expect(MALE_PORTRAITS).not.toContain(DASHA_PORTRAIT);
  });

  it('picks the new-colleague portrait from the half matching the gender', () => {
    const keys = Array.from({ length: 50 }, (_, i) => `new-colleague-${i}`);
    for (const key of keys) {
      const female = portraitForNewColleague(key, 'female');
      expect(FEMALE_PORTRAITS).toContain(female);
      expect(female).toBe(
        FEMALE_PORTRAITS[portraitIndexForKey(key) % FEMALE_PORTRAITS.length],
      );
      const male = portraitForNewColleague(key, 'male');
      expect(MALE_PORTRAITS).toContain(male);
      expect(male).toBe(
        MALE_PORTRAITS[portraitIndexForKey(key) % MALE_PORTRAITS.length],
      );
      // Детерминирован: тот же ключ — тот же портрет.
      expect(portraitForNewColleague(key, 'female')).toBe(female);
      expect(portraitForNewColleague(key, 'male')).toBe(male);
      // Без рода (или null) — прежнее поведение по полной библиотеке.
      expect(portraitForNewColleague(key)).toBe(
        COLLEAGUE_PORTRAITS[portraitIndexForKey(key)],
      );
      expect(portraitForNewColleague(key, null)).toBe(
        COLLEAGUE_PORTRAITS[portraitIndexForKey(key)],
      );
    }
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
