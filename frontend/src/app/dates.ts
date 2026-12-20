import type { Language } from '../i18n';

function locale(lang: Language): string {
  return lang === 'ru' ? 'ru-RU' : 'en-GB';
}

function safeFormat(date: Date, lang: Language, options: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat(locale(lang), options).format(date);
  } catch {
    return date.toISOString();
  }
}

/** «15.12.2026» / «15 Dec 2026» depending on the interface language. */
export function formatDate(value: string | null | undefined, lang: Language): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return safeFormat(date, lang, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** «15.12.2026, 14:05» / «15 Dec 2026, 14:05». */
export function formatDateTime(value: string | null | undefined, lang: Language): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return safeFormat(date, lang, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
