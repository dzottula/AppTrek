import { describe, expect, it } from 'vitest';
import {
  formatChatDay,
  formatChatTime,
  parseChatMarkdown,
  parseInline,
} from './markdown';

describe('parseChatMarkdown', () => {
  it('parses headings 1..6 with level clamped to 3', () => {
    const blocks = parseChatMarkdown('# A\n## B\n### C\n#### D\n###### E');
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toEqual({
      kind: 'heading',
      level: 1,
      inline: [{ kind: 'text', text: 'A' }],
    });
    expect(blocks[1]).toMatchObject({ kind: 'heading', level: 2 });
    expect(blocks[2]).toMatchObject({ kind: 'heading', level: 3 });
    expect(blocks[3]).toMatchObject({ kind: 'heading', level: 3 });
    expect(blocks[4]).toMatchObject({ kind: 'heading', level: 3 });
  });

  it('keeps paragraph line breaks', () => {
    const blocks = parseChatMarkdown('первая строка\nвторая строка\n\nвторой абзац');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      kind: 'paragraph',
      lines: [
        [{ kind: 'text', text: 'первая строка' }],
        [{ kind: 'text', text: 'вторая строка' }],
      ],
    });
    expect(blocks[1]).toEqual({
      kind: 'paragraph',
      lines: [[{ kind: 'text', text: 'второй абзац' }]],
    });
  });

  it('parses bulleted and ordered lists and splits on type change', () => {
    const blocks = parseChatMarkdown('- один\n- два\n* три\n1. раз\n2) два\n- снова');
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({
      kind: 'list',
      ordered: false,
      items: [
        [{ kind: 'text', text: 'один' }],
        [{ kind: 'text', text: 'два' }],
        [{ kind: 'text', text: 'три' }],
      ],
    });
    expect(blocks[1]).toEqual({
      kind: 'list',
      ordered: true,
      items: [
        [{ kind: 'text', text: 'раз' }],
        [{ kind: 'text', text: 'два' }],
      ],
    });
    expect(blocks[2]).toEqual({
      kind: 'list',
      ordered: false,
      items: [[{ kind: 'text', text: 'снова' }]],
    });
  });

  it('parses fenced code with and without lang, text verbatim, no inline parsing', () => {
    const blocks = parseChatMarkdown('```ts\nconst a = 1;\n  **не жирный**\n```\n\n```\nplain\n```');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      kind: 'code',
      lang: 'ts',
      text: 'const a = 1;\n  **не жирный**',
    });
    expect(blocks[1]).toEqual({ kind: 'code', lang: '', text: 'plain' });
  });

  it('parses tables and pads/truncates cells to header width', () => {
    const blocks = parseChatMarkdown(
      '| Имя | Роль |\n| --- | --- |\n| Аня | Лид |\n| Борис |\n| Вера | Dev | лишняя |\n\nдальше',
    );
    expect(blocks).toHaveLength(2);
    const table = blocks[0];
    expect(table.kind).toBe('table');
    if (table.kind !== 'table') {
      return;
    }
    expect(table.header).toEqual([
      [{ kind: 'text', text: 'Имя' }],
      [{ kind: 'text', text: 'Роль' }],
    ]);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]).toEqual([
      [{ kind: 'text', text: 'Аня' }],
      [{ kind: 'text', text: 'Лид' }],
    ]);
    expect(table.rows[1]).toEqual([[{ kind: 'text', text: 'Борис' }], []]);
    expect(table.rows[2]).toEqual([
      [{ kind: 'text', text: 'Вера' }],
      [{ kind: 'text', text: 'Dev' }],
    ]);
    expect(blocks[1]).toEqual({
      kind: 'paragraph',
      lines: [[{ kind: 'text', text: 'дальше' }]],
    });
  });

  it('parses quotes including empty quote lines', () => {
    const blocks = parseChatMarkdown('> раз\n> **два**\n>\n> три\nобычный');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      kind: 'quote',
      lines: [
        [{ kind: 'text', text: 'раз' }],
        [{ kind: 'strong', text: 'два' }],
        [],
        [{ kind: 'text', text: 'три' }],
      ],
    });
    expect(blocks[1].kind).toBe('paragraph');
  });

  it('turns --- into a rule', () => {
    expect(parseChatMarkdown('до\n\n---\n\nпосле')).toEqual([
      { kind: 'paragraph', lines: [[{ kind: 'text', text: 'до' }]] },
      { kind: 'rule' },
      { kind: 'paragraph', lines: [[{ kind: 'text', text: 'после' }]] },
    ]);
    expect(parseChatMarkdown('***')).toEqual([{ kind: 'rule' }]);
  });
});

describe('parseInline', () => {
  it('parses strong, em and code', () => {
    expect(parseInline('**b** и *i* и `c`')).toEqual([
      { kind: 'strong', text: 'b' },
      { kind: 'text', text: ' и ' },
      { kind: 'em', text: 'i' },
      { kind: 'text', text: ' и ' },
      { kind: 'code', text: 'c' },
    ]);
  });

  it('parses safe links only', () => {
    expect(parseInline('[t](https://x.ru)')).toEqual([
      { kind: 'link', text: 't', href: 'https://x.ru' },
    ]);
    expect(parseInline('[почта](mailto:a@b.ru)')).toEqual([
      { kind: 'link', text: 'почта', href: 'mailto:a@b.ru' },
    ]);
    expect(parseInline('[t](javascript:alert(1))')).toEqual([
      { kind: 'text', text: '[t](javascript:alert(1))' },
    ]);
  });

  it('does not italicize asterisk inside a word', () => {
    expect(parseInline('a*b')).toEqual([{ kind: 'text', text: 'a*b' }]);
    expect(parseInline('2 * 3 * 4')).toEqual([{ kind: 'text', text: '2 * 3 * 4' }]);
  });

  it('returns [] for empty text and keeps HTML as plain text', () => {
    expect(parseInline('')).toEqual([]);
    expect(parseInline('<script>alert(1)</script>')).toEqual([
      { kind: 'text', text: '<script>alert(1)</script>' },
    ]);
    const blocks = parseChatMarkdown('<b>hi</b>');
    const all = JSON.stringify(blocks);
    expect(all).not.toMatch(/dangerouslySetInnerHTML|innerHTML|html/i);
    expect(blocks).toEqual([
      { kind: 'paragraph', lines: [[{ kind: 'text', text: '<b>hi</b>' }]] },
    ]);
  });

  it('leaves unpaired markers as text and glues adjacent text', () => {
    expect(parseInline('a **b')).toEqual([{ kind: 'text', text: 'a **b' }]);
    expect(parseInline('x `a')).toEqual([{ kind: 'text', text: 'x `a' }]);
  });
});

describe('formatChatDay / formatChatTime', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);

  it('formats today, yesterday and a date in ru and en', () => {
    expect(formatChatDay(new Date(2026, 11, 30, 9, 0).toISOString(), 'ru', now)).toBe('Сегодня');
    expect(formatChatDay(new Date(2026, 11, 30, 9, 0).toISOString(), 'en', now)).toBe('Today');
    expect(formatChatDay(new Date(2026, 11, 29, 23, 59).toISOString(), 'ru', now)).toBe('Вчера');
    expect(formatChatDay(new Date(2026, 11, 29, 23, 59).toISOString(), 'en', now)).toBe(
      'Yesterday',
    );
    expect(formatChatDay(new Date(2026, 0, 5, 10, 0).toISOString(), 'ru', now)).toBe('05.01.2026');
    expect(formatChatDay(new Date(2026, 0, 5, 10, 0).toISOString(), 'en', now)).toBe('05/01/2026');
  });

  it('returns empty string for garbage dates', () => {
    expect(formatChatDay('not-a-date', 'ru', now)).toBe('');
    expect(formatChatDay('', 'ru', now)).toBe('');
    expect(formatChatTime('not-a-date', 'ru')).toBe('');
    expect(formatChatTime('', 'en')).toBe('');
  });

  it('formats time as HH:MM', () => {
    const iso = new Date(2026, 0, 2, 9, 5).toISOString();
    expect(formatChatTime(iso, 'ru')).toMatch(/^\d\d:\d\d$/);
    expect(formatChatTime(new Date(2026, 0, 2, 15, 42).toISOString(), 'en')).toContain('42');
  });
});
