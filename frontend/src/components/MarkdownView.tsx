import { Fragment, type ReactNode } from 'react';

/**
 * Minimal, dependency-free Markdown renderer (KNOW-02).
 *
 * The renderer builds React elements directly: no `dangerouslySetInnerHTML`
 * and no HTML parsing, so raw HTML or scripts inside a document are shown
 * as plain text and can never execute. Links only allow `http`, `https`,
 * `mailto` and in-page anchors; `javascript:`/`data:` URLs degrade to text.
 */

type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; language: string; lines: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'rule' };

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  if (
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('vbscript:') ||
    // Protocol-relative URLs leave the app's origin (//host/path).
    trimmed.startsWith('//')
  ) {
    return false;
  }
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('./')
  );
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Inline code first: its content is plain text, no further formatting.
  const codePattern = /`([^`]+)`/;
  let rest = text;
  let index = 0;
  while (rest.length > 0) {
    const codeMatch = rest.match(codePattern);
    if (codeMatch && codeMatch.index !== undefined) {
      if (codeMatch.index > 0) {
        nodes.push(
          ...renderStyled(rest.slice(0, codeMatch.index), `${keyPrefix}t${index}`),
        );
      }
      nodes.push(
        <code key={`${keyPrefix}c${index}`} className="md-code">
          {codeMatch[1]}
        </code>,
      );
      rest = rest.slice(codeMatch.index + codeMatch[0].length);
      index += 1;
      continue;
    }
    nodes.push(...renderStyled(rest, `${keyPrefix}t${index}`));
    break;
  }
  return nodes;
}

function renderStyled(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)]+)\)/;
  let rest = text;
  let index = 0;
  while (rest.length > 0) {
    const match = rest.match(pattern);
    if (match && match.index !== undefined) {
      if (match.index > 0) {
        nodes.push(<Fragment key={`${keyPrefix}p${index}`}>{rest.slice(0, match.index)}</Fragment>);
      }
      if (match[1] !== undefined) {
        nodes.push(<strong key={`${keyPrefix}b${index}`}>{match[1]}</strong>);
      } else if (match[2] !== undefined) {
        nodes.push(<em key={`${keyPrefix}i${index}`}>{match[2]}</em>);
      } else if (match[3] !== undefined && match[4] !== undefined) {
        const url = match[4];
        if (isSafeUrl(url)) {
          nodes.push(
            <a key={`${keyPrefix}a${index}`} href={url} className="md-link">
              {match[3]}
            </a>,
          );
        } else {
          nodes.push(
            <Fragment key={`${keyPrefix}u${index}`}>
              {match[3]} ({url})
            </Fragment>,
          );
        }
      }
      rest = rest.slice(match.index + match[0].length);
      index += 1;
      continue;
    }
    nodes.push(<Fragment key={`${keyPrefix}p${index}`}>{rest}</Fragment>);
    break;
  }
  return nodes;
}

function splitRow(line: string): string[] {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    // Fenced code block.
    const fence = line.match(/^```(\S*)\s*$/);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // skip the closing fence (or run past the end)
      blocks.push({ kind: 'code', language: fence[1] ?? '', lines: codeLines });
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4,
        text: heading[2].trim(),
      });
      i += 1;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line.trim())) {
      blocks.push({ kind: 'rule' });
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith('|') && i + 1 < lines.length) {
      const header = splitRow(line);
      const separator = lines[i + 1] ?? '';
      if (/^\s*\|?[\s:|-]+\|?\s*$/.test(separator) && separator.includes('-')) {
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trimStart().startsWith('|')) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        blocks.push({ kind: 'table', header, rows });
        continue;
      }
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || ordered) {
      const isOrdered = Boolean(ordered);
      const itemPattern = isOrdered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*]\s+(.*)$/;
      const items: string[] = [];
      while (i < lines.length) {
        const itemMatch = lines[i].match(itemPattern);
        if (itemMatch) {
          items.push(itemMatch[1]);
          i += 1;
        } else if (lines[i].trim() !== '' && items.length > 0 && /^\s{2,}\S/.test(lines[i])) {
          // Continuation line of the previous item.
          items[items.length - 1] += ` ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'list', ordered: isOrdered, items });
      continue;
    }
    if (line.trimStart().startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('>')) {
        quoteLines.push(lines[i].trimStart().slice(1).trim());
        i += 1;
      }
      blocks.push({ kind: 'quote', text: quoteLines.join(' ') });
      continue;
    }
    // Paragraph: gather until a blank line or the start of another block.
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith('|') &&
      !lines[i].trimStart().startsWith('>')
    ) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
    }
  }
  return blocks;
}

export function MarkdownView({ source }: { source: string }) {
  const blocks = parseBlocks(source ?? '');
  const headingTags = { 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4' } as const;
  return (
    <div className="md-body">
      {blocks.map((block, index) => {
        const key = `b${index}`;
        switch (block.kind) {
          case 'heading': {
            const Tag = headingTags[block.level] as 'h1';
            return <Tag key={key}>{renderInline(block.text, key)}</Tag>;
          }
          case 'paragraph':
            return <p key={key}>{renderInline(block.text, key)}</p>;
          case 'code':
            return (
              <pre key={key} className="md-pre" data-language={block.language || undefined}>
                <code>{block.lines.join('\n')}</code>
              </pre>
            );
          case 'quote':
            return <blockquote key={key}>{renderInline(block.text, key)}</blockquote>;
          case 'list':
            return block.ordered ? (
              <ol key={key}>
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}i${itemIndex}`}>{renderInline(item, `${key}i${itemIndex}`)}</li>
                ))}
              </ol>
            ) : (
              <ul key={key}>
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}i${itemIndex}`}>{renderInline(item, `${key}i${itemIndex}`)}</li>
                ))}
              </ul>
            );
          case 'table':
            return (
              <div key={key} className="md-table-wrap">
                <table>
                  <thead>
                    <tr>
                      {block.header.map((cell, cellIndex) => (
                        <th key={`${key}h${cellIndex}`}>
                          {renderInline(cell, `${key}h${cellIndex}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rowIndex) => (
                      <tr key={`${key}r${rowIndex}`}>
                        {row.map((cell, cellIndex) => (
                          <td key={`${key}r${rowIndex}c${cellIndex}`}>
                            {renderInline(cell, `${key}r${rowIndex}c${cellIndex}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'rule':
            return <hr key={key} />;
          default:
            return null;
        }
      })}
    </div>
  );
}
