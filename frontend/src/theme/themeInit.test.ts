import { beforeEach, describe, expect, it } from 'vitest';

// node-типы (@types/node) в проекте не установлены и новые зависимости
// запрещены брифом, поэтому тип встроенного модуля объявляем локально, а
// сам модуль берём динамическим import по переменной: статический
// specifier 'node:fs' tsc без @types/node разрешить не может; в рантайме
// vitest внешализирует его как встроенный модуль Node.
interface FsModule {
  readFileSync(path: string, encoding: 'utf8'): string;
}

const fsSpecifier: string = 'node:fs';
const { readFileSync } = (await import(
  /* @vite-ignore */ fsSpecifier
)) as FsModule;

// Путь от этого файла (src/theme) к public/theme-init.js в корне frontend.
// vitest отдаёт import.meta.url как file://-URL (в Windows-варианте —
// file:///D:/…), поэтому приводим его к обычному путю; «../..» поднимает
// из src/theme в корень frontend, а их сводит node:fs.
function themeInitPath(): string {
  const url = import.meta.url;
  let filePath = url.startsWith('file://') ? url.slice('file://'.length) : url;
  if (/^\/[A-Za-z]:\//.test(filePath)) {
    filePath = filePath.slice(1);
  }
  const dir = filePath.replace(/[\\/][^\\/]*$/, '');
  return `${dir}/../../public/theme-init.js`;
}

const source = readFileSync(themeInitPath(), 'utf8');

// Скрипт — IIFE без модульных экспортов; выполняем его содержимое в jsdom.
function runThemeInit(): void {
  new Function(source)();
}

describe('theme-init.js', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    document.getElementById('app-favicon')?.remove();
  });

  it('applies the stored light theme', () => {
    localStorage.setItem('apptrek.theme', 'light');

    runThemeInit();

    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('applies the stored dark theme', () => {
    localStorage.setItem('apptrek.theme', 'dark');

    runThemeInit();

    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('falls back to dark without a stored value', () => {
    runThemeInit();

    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('falls back to dark on a garbage value', () => {
    localStorage.setItem('apptrek.theme', 'sepia');

    runThemeInit();

    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  // UX-BRAND-01: favicon следует за темой.

  function appendFaviconLink(): HTMLLinkElement {
    const link = document.createElement('link');
    link.id = 'app-favicon';
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    link.href = '/brand/favicon-dark.svg';
    document.head.appendChild(link);
    return link;
  }

  // Записи MutationObserver доставляются асинхронно: ждём макротаск.
  const flushAsync = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 0));

  it('updates the favicon href to the light file for the light theme', () => {
    const link = appendFaviconLink();
    localStorage.setItem('apptrek.theme', 'light');

    runThemeInit();

    expect(link.getAttribute('href')).toBe('/brand/favicon-light.svg');
  });

  it('keeps the dark favicon for the dark theme', () => {
    const link = appendFaviconLink();
    localStorage.setItem('apptrek.theme', 'dark');

    runThemeInit();

    expect(link.getAttribute('href')).toBe('/brand/favicon-dark.svg');
  });

  it('follows a later theme switch through data-theme (ThemeProvider)', async () => {
    const link = appendFaviconLink();

    runThemeInit();

    expect(link.getAttribute('href')).toBe('/brand/favicon-dark.svg');

    document.documentElement.setAttribute('data-theme', 'light');
    await flushAsync();
    expect(link.getAttribute('href')).toBe('/brand/favicon-light.svg');

    document.documentElement.setAttribute('data-theme', 'dark');
    await flushAsync();
    expect(link.getAttribute('href')).toBe('/brand/favicon-dark.svg');
  });

  it('does not fail when the favicon link is missing', () => {
    expect(() => runThemeInit()).not.toThrow();

    document.documentElement.setAttribute('data-theme', 'light');
    expect(document.getElementById('app-favicon')).toBeNull();
  });
});
