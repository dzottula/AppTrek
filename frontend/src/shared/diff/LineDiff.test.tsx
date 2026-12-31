import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LineDiff } from './LineDiff';
import { diffLines } from './diffLines';

describe('lineDiff (LCS по строкам)', () => {
  it('находит добавленные, удалённые и неизменные строки', () => {
    const result = diffLines('a\nb\nc', 'a\nx\nc');
    expect(result.total).toBe(4);
    expect(result.rows.map((row) => [row.type, row.text])).toEqual([
      ['same', 'a'],
      ['removed', 'b'],
      ['added', 'x'],
      ['same', 'c'],
    ]);
    expect(result.truncated).toBe(false);
  });

  it('проставляет номера строк старого и нового текстов', () => {
    const result = diffLines('один\nдва\nтри', 'один\nтри\nчетыре');
    expect(result.rows).toEqual([
      { type: 'same', text: 'один', oldNumber: 1, newNumber: 1 },
      { type: 'removed', text: 'два', oldNumber: 2, newNumber: null },
      { type: 'same', text: 'три', oldNumber: 3, newNumber: 2 },
      { type: 'added', text: 'четыре', oldNumber: null, newNumber: 3 },
    ]);
  });

  it('отмечает усечение, когда строк больше лимита', () => {
    const before = Array.from({ length: 12 }, (_, i) => `старая ${i + 1}`).join('\n');
    const after = Array.from({ length: 12 }, (_, i) => `новая ${i + 1}`).join('\n');
    const result = diffLines(before, after, 5);
    expect(result.total).toBe(24);
    expect(result.rows).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it('пустые тексты дают пустой дифф без строк', () => {
    expect(diffLines('', '')).toEqual({ rows: [], total: 0, truncated: false });
  });
});

describe('LineDiff (компонент)', () => {
  it('показывает добавленные и удалённые строки с типами', () => {
    render(
      <LineDiff
        before={'Было строкой\nвторой'}
        after={'Стало строкой\nвторой'}
        ariaLabel="Разница текста"
      />,
    );
    const diff = screen.getByRole('figure', { name: 'Разница текста' });
    expect(diff).toHaveAttribute('data-line-diff-truncated', 'false');
    expect(diff.querySelectorAll('[data-line-type="added"]')).toHaveLength(1);
    expect(diff.querySelectorAll('[data-line-type="removed"]')).toHaveLength(1);
    expect(diff.querySelectorAll('[data-line-type="same"]')).toHaveLength(1);
    expect(screen.getByText('Стало строкой')).toBeInTheDocument();
    expect(screen.getByText('Было строкой')).toBeInTheDocument();
  });

  it('показывает подпись усечения с подстановкой лимита', () => {
    const before = Array.from({ length: 9 }, (_, i) => `старая ${i + 1}`).join('\n');
    const after = Array.from({ length: 9 }, (_, i) => `новая ${i + 1}`).join('\n');
    render(<LineDiff before={before} after={after} maxRows={3} truncatedLabel="…показаны первые {count} строки" />);
    expect(screen.getByRole('note')).toHaveTextContent('…показаны первые 3 строки');
    expect(screen.queryByText('новая 4')).not.toBeInTheDocument();
  });
});
