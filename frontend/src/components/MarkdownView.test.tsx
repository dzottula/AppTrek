import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MarkdownView } from './MarkdownView';

describe('MarkdownView', () => {
  it('renders headings, lists and code blocks', () => {
    const source = ['# Title', '', '- one', '- two', '', '```ts', 'const x = 1;', '```'].join('\n');
    const { container } = render(<MarkdownView source={source} />);
    expect(container.querySelector('h1')?.textContent).toBe('Title');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(container.querySelector('pre')?.textContent).toBe('const x = 1;');
  });

  it('renders tables', () => {
    const source = ['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n');
    const { container } = render(<MarkdownView source={source} />);
    expect(container.querySelectorAll('th')).toHaveLength(2);
    expect(container.querySelectorAll('td')).toHaveLength(2);
  });

  it('renders raw HTML and scripts as plain text', () => {
    const { container } = render(
      <MarkdownView source="<script>window.__pwned = true;</script>" />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<script>');
    expect(container.textContent).toContain('window.__pwned');
  });

  it('degrades javascript: links to plain text', () => {
    const { container } = render(
      <MarkdownView source="[click me](javascript:alert(1))" />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('click me');
  });

  it('degrades protocol-relative links to plain text and keeps safe anchors', () => {
    const { container } = render(
      <MarkdownView source="[t](//evil.example/a) [ok](https://example.com/a) [in](/projects/p1/knowledge)" />,
    );
    const anchors = Array.from(container.querySelectorAll('a'));
    expect(anchors.map((anchor) => anchor.getAttribute('href'))).toEqual([
      'https://example.com/a',
      '/projects/p1/knowledge',
    ]);
    // The protocol-relative link degrades to plain text, like javascript:.
    expect(container.textContent).toContain('t (//evil.example/a)');
  });

  it('keeps safe links as anchors', () => {
    const { container } = render(
      <MarkdownView source="[docs](https://example.test/docs)" />,
    );
    const anchor = container.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.test/docs');
  });

  it('renders inline formatting', () => {
    const { container } = render(<MarkdownView source="**bold** and *em*" />);
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('em')?.textContent).toBe('em');
  });
});
