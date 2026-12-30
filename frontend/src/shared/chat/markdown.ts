import type { ChatLang } from './chatText';

export type ChatInline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; text: string; href: string };

export interface ChatTableBlock {
  kind: 'table';
  header: ChatInline[][];
  rows: ChatInline[][][];
}

export type ChatBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; inline: ChatInline[] }
  | { kind: 'paragraph'; lines: ChatInline[][] }
  | { kind: 'list'; ordered: boolean; items: ChatInline[][] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'quote'; lines: ChatInline[][] }
  | ChatTableBlock
  | { kind: 'rule' };

const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const RULE_RE = /^(-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_SEP_RE = /^[|\-: ]+$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const UL_RE = /^\s*[-*+]\s+(.+)$/;
const OL_RE = /^\s*\d+[.)]\s+(.+)$/;
const LINK_RE = /^\[([^\]]*)\]\(([^)\s]*)\)/;
const ALNUM_RE = /[\p{L}\p{N}]/u;

function isTableStart(lines: string[], index: number): boolean {
  const current = lines[index];
  if (current === undefined || !current.trim().startsWith('|')) {
    return false;
  }
  const next = lines[index + 1];
  if (next === undefined) {
    return false;
  }
  return (
    TABLE_SEP_RE.test(next) &&
    next.includes('-') &&
    next.includes('|')
  );
}

function splitTableRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith('|')) {
    body = body.slice(1);
  }
  if (body.endsWith('|')) {
    body = body.slice(0, -1);
  }
  return body.split('|');
}

function parseTableRow(line: string, width: number): ChatInline[][] {
  const cells = splitTableRow(line).map((cell) => parseInline(cell.trim()));
  if (cells.length > width) {
    cells.length = width;
  }
  while (cells.length < width) {
    cells.push([]);
  }
  return cells;
}

export function parseChatMarkdown(content: string): ChatBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: ChatBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Ограда кода
    if (line.startsWith('```')) {
      const lang = line.slice(3).trim().split(/\s+/)[0] ?? '';
      i += 1;
      const code: string[] = [];
      while (i < lines.length && !lines[i].startsWith('```')) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // закрывающая ограда
      }
      blocks.push({ kind: 'code', lang, text: code.join('\n') });
      continue;
    }

    // Заголовок
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length, 3) as 1 | 2 | 3;
      blocks.push({ kind: 'heading', level, inline: parseInline(heading[2].trim()) });
      i += 1;
      continue;
    }

    // Горизонтальная линия
    if (RULE_RE.test(line)) {
      blocks.push({ kind: 'rule' });
      i += 1;
      continue;
    }

    // Таблица
    if (isTableStart(lines, i)) {
      const headerCells = splitTableRow(line).map((cell) => parseInline(cell.trim()));
      const width = headerCells.length;
      i += 2; // строка заголовка + разделитель
      const rows: ChatInline[][][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(parseTableRow(lines[i], width));
        i += 1;
      }
      blocks.push({ kind: 'table', header: headerCells, rows });
      continue;
    }

    // Цитата
    if (QUOTE_RE.test(line)) {
      const quoteLines: ChatInline[][] = [];
      while (i < lines.length) {
        const match = QUOTE_RE.exec(lines[i]);
        if (!match) {
          break;
        }
        quoteLines.push(match[1].trim() === '' ? [] : parseInline(match[1]));
        i += 1;
      }
      blocks.push({ kind: 'quote', lines: quoteLines });
      continue;
    }

    // Список (маркированный или нумерованный)
    const ul = UL_RE.exec(line);
    const ol: RegExpExecArray | null = ul ? null : OL_RE.exec(line);
    if (ul || ol) {
      const ordered = ol !== null;
      const items: ChatInline[][] = [];
      while (i < lines.length) {
        const current = lines[i];
        const itemMatch = ordered ? OL_RE.exec(current) : UL_RE.exec(current);
        if (!itemMatch) {
          break;
        }
        items.push(parseInline(itemMatch[1].trim()));
        i += 1;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    // Параграф
    const paragraphLines: ChatInline[][] = [];
    while (i < lines.length) {
      const current = lines[i];
      if (current.trim() === '') {
        break;
      }
      if (
        current.startsWith('```') ||
        HEADING_RE.test(current) ||
        RULE_RE.test(current) ||
        isTableStart(lines, i) ||
        QUOTE_RE.test(current) ||
        UL_RE.test(current) ||
        OL_RE.test(current)
      ) {
        break;
      }
      paragraphLines.push(parseInline(current.trim()));
      i += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraphLines });
  }

  return blocks;
}

function isAlnum(ch: string | undefined): boolean {
  return ch !== undefined && ALNUM_RE.test(ch);
}

/** Разбор ссылки в начале строки; null, если ссылки здесь нет. */
function matchLink(text: string, index: number): { inline: ChatInline; length: number } | null {
  const match = LINK_RE.exec(text.slice(index));
  if (!match) {
    return null;
  }
  const [whole, label, href] = match;
  if (
    !href.startsWith('http://') &&
    !href.startsWith('https://') &&
    !href.startsWith('mailto:')
  ) {
    return null;
  }
  return { inline: { kind: 'link', text: label, href }, length: whole.length };
}

function parseSegment(segment: string): ChatInline[] {
  const result: ChatInline[] = [];
  let text = '';
  const flush = () => {
    if (text !== '') {
      result.push({ kind: 'text', text });
      text = '';
    }
  };

  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];

    // Ссылка
    if (ch === '[') {
      const link = matchLink(segment, i);
      if (link) {
        flush();
        result.push(link.inline);
        i += link.length;
        continue;
      }
    }

    // Жирный: **...**
    if (ch === '*' && segment[i + 1] === '*') {
      const close = segment.indexOf('**', i + 2);
      if (close > i + 2) {
        flush();
        result.push({ kind: 'strong', text: segment.slice(i + 2, close) });
        i = close + 2;
        continue;
      }
    }

    // Курсив: *...* (не внутри слова и не вплотную к пробелу)
    if (ch === '*') {
      const prev = i > 0 ? segment[i - 1] : undefined;
      const next = segment[i + 1];
      if (
        !isAlnum(prev) &&
        next !== undefined &&
        next !== '*' &&
        next !== ' ' &&
        next !== '\t'
      ) {
        // ищем закрывающую одиночную звёздочку
        let close = -1;
        for (let j = i + 1; j < segment.length; j += 1) {
          if (segment[j] !== '*') {
            continue;
          }
          if (segment[j + 1] === '*') {
            j += 1; // пропускаем часть пары **
            continue;
          }
          const before = segment[j - 1];
          if (before === ' ' || before === '\t') {
            continue;
          }
          close = j;
          break;
        }
        if (close > i + 1) {
          flush();
          result.push({ kind: 'em', text: segment.slice(i + 1, close) });
          i = close + 1;
          continue;
        }
      }
    }

    text += ch;
    i += 1;
  }

  flush();
  return result;
}

export function parseInline(text: string): ChatInline[] {
  if (text === '') {
    return [];
  }

  const result: ChatInline[] = [];
  const codeSpan = /`([^`]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = codeSpan.exec(text)) !== null) {
    if (match.index > last) {
      result.push(...parseSegment(text.slice(last, match.index)));
    }
    result.push({ kind: 'code', text: match[1] });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    result.push(...parseSegment(text.slice(last)));
  }

  // Склейка соседних текстовых кусков
  const merged: ChatInline[] = [];
  for (const part of result) {
    const prev = merged[merged.length - 1];
    if (part.kind === 'text' && prev && prev.kind === 'text') {
      merged[merged.length - 1] = { kind: 'text', text: prev.text + part.text };
    } else if (part.kind === 'text' && part.text === '') {
      continue;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function parseDate(iso: string): Date | null {
  if (!iso) {
    return null;
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function localeFor(lang: ChatLang): string {
  return lang === 'ru' ? 'ru-RU' : 'en-GB';
}

export function formatChatDay(iso: string, lang: ChatLang, now: Date = new Date()): string {
  const date = parseDate(iso);
  if (!date) {
    return '';
  }
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  if (diffDays === 0) {
    return lang === 'ru' ? 'Сегодня' : 'Today';
  }
  if (diffDays === 1) {
    return lang === 'ru' ? 'Вчера' : 'Yesterday';
  }
  return date.toLocaleDateString(localeFor(lang), {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function formatChatTime(iso: string, lang: ChatLang): string {
  const date = parseDate(iso);
  if (!date) {
    return '';
  }
  return date.toLocaleTimeString(localeFor(lang), {
    hour: '2-digit',
    minute: '2-digit',
  });
}
