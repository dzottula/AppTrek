import { useMemo } from 'react';
import { cx } from '../ui/cx';
import { diffLines, type LineDiffRowType } from './diffLines';
import './diff.css';

export interface LineDiffProps {
  before: string;
  after: string;
  /** Лимит строк (по умолчанию 400) — защита DOM от огромных документов. */
  maxRows?: number;
  /** Подпись строки «показано частично» (строка интерфейса раздела). */
  truncatedLabel?: string;
  ariaLabel?: string;
  testId?: string;
}

const SIGN: Record<LineDiffRowType, string> = {
  same: ' ',
  added: '+',
  removed: '−',
};

/**
 * Построчный дифф «было/стало» (KNOW-04 §7.2): строки без изменений,
 * удалённые и добавленные. Только представление — сопоставление строк
 * выполняет lineDiff.ts; подсветка — токены темы (обе темы, без хардкода).
 */
export function LineDiff({
  before,
  after,
  maxRows = 400,
  truncatedLabel,
  ariaLabel,
  testId,
}: LineDiffProps) {
  const result = useMemo(() => diffLines(before, after, maxRows), [before, after, maxRows]);
  return (
    <div
      className="line-diff"
      role="figure"
      aria-label={ariaLabel}
      data-testid={testId}
      data-line-diff-total={result.total}
      data-line-diff-truncated={result.truncated ? 'true' : 'false'}
    >
      {result.rows.map((row, index) => (
        <div
          key={`${index}-${row.type}`}
          className={cx('line-diff__row', `line-diff__row--${row.type}`)}
          data-line-type={row.type}
        >
          <span className="line-diff__num" aria-hidden="true">
            {row.oldNumber ?? ''}
          </span>
          <span className="line-diff__num" aria-hidden="true">
            {row.newNumber ?? ''}
          </span>
          <span className="line-diff__sign" aria-hidden="true">
            {SIGN[row.type]}
          </span>
          <span className="line-diff__text">{row.text === '' ? '\u00A0' : row.text}</span>
        </div>
      ))}
      {result.truncated && truncatedLabel ? (
        <div className="line-diff__more" role="note">
          {truncatedLabel.replace('{count}', String(maxRows))}
        </div>
      ) : null}
    </div>
  );
}
