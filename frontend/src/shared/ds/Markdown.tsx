import type { ReactNode } from 'react';

/**
 * Безопасный рендер Markdown-подобного текста в React-элементы.
 * Весь текст остаётся строками React: HTML из содержимого никогда не
 * превращается в разметку DOM (без dangerouslySetInnerHTML).
 * Поддержка по спецификации §5.5: заголовки, абзацы, списки, `code`, **жирный**.
 */

const INLINE_PATTERN = /(\*\*[^*]+\*\*|`[^`]+`)/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;
  INLINE_PATTERN.lastIndex = 0;
  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const token = match[0];
    if (token.startsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b${index}`}>{token.slice(2, -2)}</strong>,
      );
    } else {
      nodes.push(<code key={`${keyPrefix}-c${index}`}>{token.slice(1, -1)}</code>);
    }
    index += 1;
    last = match.index + token.length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

type Block = { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] };

/** Разбор на блоки без превращения текста в HTML. */
export function parseMarkdownBlocks(content: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push({ kind: 'list', ordered: list.ordered, items: list.items });
      list = null;
    }
  };

  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    const ordered = /^\d+[.)]\s+(.*)$/.exec(line);

    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({
        kind: 'heading',
        level: Math.min(heading[1].length, 3) as 1 | 2 | 3,
        text: heading[2],
      });
    } else if (bullet) {
      flushParagraph();
      if (!list || list.ordered) {
        flushList();
        list = { ordered: false, items: [] };
      }
      list.items.push(bullet[1]);
    } else if (ordered) {
      flushParagraph();
      if (!list || !list.ordered) {
        flushList();
        list = { ordered: true, items: [] };
      }
      list.items.push(ordered[1]);
    } else if (line.trim() === '') {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return blocks;
}

const HEADING_TAGS = ['h3', 'h4', 'h5'] as const;

export interface MarkdownProps {
  content: string;
  className?: string;
}

/**
 * Общий безопасный рендер Markdown: заголовки, абзацы, списки, `code`,
 * **жирный**. Весь текст остаётся React-строками; HTML из содержимого никогда
 * не превращается в разметку DOM (без dangerouslySetInnerHTML).
 */
export function Markdown({ content, className }: MarkdownProps) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className={className ? `ds-markdown ${className}` : 'ds-markdown'}>
      {blocks.map((block, index) => {
        if (block.kind === 'heading') {
          const Tag = HEADING_TAGS[block.level - 1];
          return (
            <Tag key={index}>
              {renderInline(block.text, `h-${index}`)}
            </Tag>
          );
        }
        if (block.kind === 'list') {
          const items = block.items;
          return block.ordered ? (
            <ol key={index}>
              {items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  {renderInline(item, `oli-${index}-${itemIndex}`)}
                </li>
              ))}
            </ol>
          ) : (
            <ul key={index}>
              {items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  {renderInline(item, `uli-${index}-${itemIndex}`)}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={index}>{renderInline(block.text, `p-${index}`)}</p>
        );
      })}
    </div>
  );
}
