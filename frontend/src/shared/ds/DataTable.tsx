import { useMemo, useState, type ReactNode } from 'react';
import { cx } from '../ui/cx';
import { IconChevronDown, IconChevronUp } from '../ui/icons';

export interface DataTableColumn<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  /** Когда задан — колонка сортируемая. */
  sortValue?: (row: T) => string | number;
  align?: 'left' | 'right';
  width?: string;
}

export interface DataTableProps<T> {
  columns: Array<DataTableColumn<T>>;
  rows: T[];
  rowKey: (row: T) => string;
  ariaLabel?: string;
  /** Минимальная ширина таблицы внутри горизонтальной прокрутки, px. */
  minWidth?: number;
  defaultSort?: { key: string; dir: 'asc' | 'desc' };
  emptyText?: ReactNode;
  /** Подпись таблицы над шапкой (caption). */
  caption?: ReactNode;
  onRowClick?: (row: T) => void;
  className?: string;
}

type SortState = { key: string; dir: 'asc' | 'desc' } | null;

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  ariaLabel,
  minWidth,
  defaultSort,
  emptyText,
  caption,
  onRowClick,
  className,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<SortState>(defaultSort ?? null);

  const sortedRows = useMemo(() => {
    if (!sort) {
      return rows;
    }
    const column = columns.find((entry) => entry.key === sort.key);
    if (!column?.sortValue) {
      return rows;
    }
    const factor = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const left = column.sortValue!(a);
      const right = column.sortValue!(b);
      if (left < right) {
        return -1 * factor;
      }
      if (left > right) {
        return 1 * factor;
      }
      return 0;
    });
  }, [rows, sort, columns]);

  const toggleSort = (key: string) => {
    setSort((current) => {
      if (!current || current.key !== key) {
        return { key, dir: 'asc' };
      }
      if (current.dir === 'asc') {
        return { key, dir: 'desc' };
      }
      return null;
    });
  };

  return (
    <div className={cx('ds-table-wrap', className)}>
      <table
        className="ds-table"
        aria-label={ariaLabel}
        style={minWidth ? { minWidth: `${minWidth}px` } : undefined}
      >
        {caption ? <caption className="ds-table-caption">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((column) => {
              const sorted = sort?.key === column.key;
              const alignClass =
                column.align === 'right' ? 'ds-col--right' : undefined;
              return (
                <th
                  key={column.key}
                  className={alignClass}
                  style={column.width ? { width: column.width } : undefined}
                  aria-sort={
                    sorted
                      ? sort!.dir === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : column.sortValue
                        ? 'none'
                        : undefined
                  }
                >
                  {column.sortValue ? (
                    <button
                      type="button"
                      className="ds-th-sort"
                      onClick={() => toggleSort(column.key)}
                    >
                      {column.header}
                      {sorted ? (
                        sort!.dir === 'asc' ? (
                          <IconChevronUp size={14} />
                        ) : (
                          <IconChevronDown size={14} />
                        )
                      ) : null}
                    </button>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sortedRows.length === 0 ? (
            <tr>
              <td className="ds-table-empty" colSpan={columns.length}>
                {emptyText ?? 'Нет данных'}
              </td>
            </tr>
          ) : (
            sortedRows.map((row) => (
              <tr
                key={rowKey(row)}
                className={cx(onRowClick && 'is-clickable')}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
              >
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={
                      column.align === 'right' ? 'ds-col--right' : undefined
                    }
                  >
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
