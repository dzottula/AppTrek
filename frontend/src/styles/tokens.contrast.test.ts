import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const stylesDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(stylesDir, '..');
const tokensText = readFileSync(join(stylesDir, 'tokens.css'), 'utf8');

function block(selector: string): Record<string, string> {
  const start = tokensText.indexOf(`${selector} {`);
  if (start < 0) {
    throw new Error(`блок ${selector} не найден в tokens.css`);
  }
  const end = tokensText.indexOf('}', start);
  const body = tokensText.slice(start, end);
  const entries: Record<string, string> = {};
  const pattern = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    entries[match[1]] = match[2].trim();
  }
  return entries;
}

const dark = block(':root');
const light = { ...dark, ...block("html[data-theme='light']") };

function resolveToken(tokens: Record<string, string>, name: string, depth = 0): string {
  const value = tokens[name];
  if (value === undefined) {
    throw new Error(`токен ${name} не определён`);
  }
  if (depth > 5) {
    throw new Error(`циклический токен ${name}`);
  }
  const alias = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(value);
  return alias ? resolveToken(tokens, alias[1], depth + 1) : value;
}

type Rgb = [number, number, number];

function parseColor(raw: string): Rgb {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim());
  if (hex) {
    const value = hex[1];
    const full =
      value.length === 3
        ? value
            .split('')
            .map((char) => char + char)
            .join('')
        : value;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  }
  throw new Error(`не удалось разобрать цвет ${raw}`);
}

function channel(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(tokens: Record<string, string>, fg: string, bg: string): number {
  const left = luminance(parseColor(resolveToken(tokens, fg)));
  const right = luminance(parseColor(resolveToken(tokens, bg)));
  const [hi, lo] = left > right ? [left, right] : [right, left];
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT_PAIRS: Array<[string, string]> = [
  ['--ink', '--bg'],
  ['--ink', '--surface'],
  ['--ink', '--side'],
  ['--ink', '--sel'],
  ['--muted', '--bg'],
  ['--muted', '--surface'],
  ['--muted', '--side'],
  ['--muted', '--sel'],
  ['--accent', '--bg'],
  ['--accent', '--surface'],
  ['--accent', '--side'],
  ['--accent', '--sel'],
  ['--warn', '--bg'],
  ['--warn', '--surface'],
  ['--danger', '--bg'],
  ['--danger', '--surface'],
  ['--info', '--bg'],
  ['--info', '--surface'],
  ['--green', '--bg'],
  ['--green', '--surface'],
  ['--on-accent', '--accent'],
  ['--on-danger', '--danger'],
  ['--on-warn', '--warn'],
  ['--on-info', '--info'],
];

const NON_TEXT_PAIRS: Array<[string, string]> = [
  ['--line-strong', '--bg'],
  ['--line-strong', '--surface'],
  ['--focus', '--bg'],
  ['--focus', '--surface'],
];

describe('токены: контраст WCAG 2.2 AA в обеих темах', () => {
  for (const [themeName, tokens] of [
    ['Observatory (dark)', dark],
    ['Alpine Soft (light)', light],
  ] as const) {
    it(`${themeName}: текст — не ниже 4.5:1`, () => {
      const failures = TEXT_PAIRS.map(([fg, bg]) => ({
        pair: `${fg} на ${bg}`,
        ratio: Number(contrast(tokens, fg, bg).toFixed(2)),
      })).filter((entry) => entry.ratio < 4.5);
      expect(failures).toEqual([]);
    });

    it(`${themeName}: границы и фокус — не ниже 3:1`, () => {
      const failures = NON_TEXT_PAIRS.map(([fg, bg]) => ({
        pair: `${fg} на ${bg}`,
        ratio: Number(contrast(tokens, fg, bg).toFixed(2)),
      })).filter((entry) => entry.ratio < 3);
      expect(failures).toEqual([]);
    });

    it(`${themeName}: шкала и каркас заданы`, () => {
      for (const token of [
        '--surface-2',
        '--field',
        '--line-strong',
        '--accent-hover',
        '--accent-soft',
        '--warn-soft',
        '--danger-soft',
        '--info-soft',
        '--green-soft',
        '--shadow-drop',
        '--shadow-modal',
        '--text-2xs',
        '--text-2xl',
        '--sp-1',
        '--sp-13',
        '--radius-sm',
        '--control-md',
        '--icon-md',
        '--sidebar-w',
        '--topbar-h',
        '--dur-fast',
        '--ease',
      ]) {
        expect(resolveToken(tokens, token), token).toBeTruthy();
      }
    });
  }

  it('светлая тема исправлена относительно прежних значений ниже AA', () => {
    // Прежние --muted #657772 / --accent #237d70 давали < 4.5:1 на --bg.
    expect(resolveToken(light, '--muted')).not.toBe('#657772');
    expect(resolveToken(light, '--accent')).not.toBe('#237d70');
    expect(contrast(light, '--muted', '--bg')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light, '--accent', '--bg')).toBeGreaterThanOrEqual(4.5);
  });
});

function cssFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      result.push(...cssFiles(full));
    } else if (entry.endsWith('.css')) {
      result.push(full);
    }
  }
  return result;
}

describe('токены: единый источник', () => {
  const entries = cssFiles(srcDir).map(
    (file) => [file.slice(srcDir.length + 1).replace(/\\/g, '/'), readFileSync(file, 'utf8')] as const,
  );
  const designSystemPath = entries.find(([path]) => path.endsWith('design-system.css'));

  it('цветовые литералы встречаются только в tokens.css', () => {
    const offenders = entries
      .filter(([path]) => !path.endsWith('styles/tokens.css'))
      .filter(([, text]) =>
        /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(
          text.replace(/\/\*[\s\S]*?\*\//g, ''),
        ),
      )
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('design-system.css не переопределяет дизайн-токены', () => {
    expect(designSystemPath).toBeTruthy();
    const text = designSystemPath![1];
    const colourTokens = [
      '--bg',
      '--surface',
      '--surface-2',
      '--side',
      '--sel',
      '--field',
      '--line',
      '--line-strong',
      '--accent',
      '--accent-hover',
      '--ink',
      '--muted',
      '--warn',
      '--green',
      '--danger',
      '--info',
      '--focus',
      '--disabled',
      '--overlay',
      '--shadow-drop',
      '--shadow-modal',
    ];
    for (const token of colourTokens) {
      expect(text).not.toMatch(new RegExp(`(^|[\\s{])${token}\\s*:`, 'm'));
    }
  });

  it('отключение движения при prefers-reduced-motion действует на всё приложение', () => {
    expect(designSystemPath).toBeTruthy();
    const designSystem = designSystemPath![1];
    expect(designSystem).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*{\s*\*/);
    expect(designSystem).not.toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*{\s*\.ds/,
    );
  });
});
