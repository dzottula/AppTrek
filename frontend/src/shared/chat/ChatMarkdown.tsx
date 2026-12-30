import { Fragment } from 'react';
import { cx } from '../ui/cx';
import { parseChatMarkdown, type ChatBlock, type ChatInline } from './markdown';

function renderInline(inline: ChatInline[], keyPrefix: string) {
  return inline.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (part.kind) {
      case 'strong':
        return <strong key={key}>{part.text}</strong>;
      case 'em':
        return <em key={key}>{part.text}</em>;
      case 'code':
        return <code key={key}>{part.text}</code>;
      case 'link':
        return (
          <a key={key} href={part.href} target="_blank" rel="noopener noreferrer">
            {part.text}
          </a>
        );
      case 'text':
      default:
        return <Fragment key={key}>{part.text}</Fragment>;
    }
  });
}

function renderLines(lines: ChatInline[][], keyPrefix: string) {
  return lines.map((line, index) => (
    <Fragment key={`${keyPrefix}-l${index}`}>
      {index > 0 ? <br /> : null}
      {renderInline(line, `${keyPrefix}-i${index}`)}
    </Fragment>
  ));
}

function renderBlock(block: ChatBlock, index: number) {
  const key = `b${index}`;
  switch (block.kind) {
    case 'heading': {
      const Tag = block.level === 1 ? 'h3' : block.level === 2 ? 'h4' : 'h5';
      return <Tag key={key}>{renderInline(block.inline, key)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{renderLines(block.lines, key)}</p>;
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return (
        <Tag key={key}>
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-item${itemIndex}`}>
              {renderInline(item, `${key}-item${itemIndex}`)}
            </li>
          ))}
        </Tag>
      );
    }
    case 'code':
      return (
        <pre key={key}>
          <code className={block.lang ? `language-${block.lang}` : undefined}>{block.text}</code>
        </pre>
      );
    case 'quote':
      return (
        <blockquote key={key}>
          {block.lines
            .filter((line) => line.length > 0)
            .map((line, lineIndex) => (
              <p key={`${key}-p${lineIndex}`}>{renderInline(line, `${key}-p${lineIndex}`)}</p>
            ))}
        </blockquote>
      );
    case 'table':
      return (
        <div className="apptrek-chat-md__table" key={key}>
          <table>
            <thead>
              <tr>
                {block.header.map((cell, cellIndex) => (
                  <th key={`${key}-h${cellIndex}`}>
                    {renderInline(cell, `${key}-h${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`${key}-r${rowIndex}`}>
                  {row.map((cell, cellIndex) => (
                    <td key={`${key}-r${rowIndex}c${cellIndex}`}>
                      {renderInline(cell, `${key}-r${rowIndex}c${cellIndex}`)}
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
}

export function ChatMarkdown({ content, className }: { content: string; className?: string }) {
  const blocks = parseChatMarkdown(content);
  return <div className={cx('apptrek-chat-md', className)}>{blocks.map(renderBlock)}</div>;
}
