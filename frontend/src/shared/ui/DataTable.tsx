import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { cx } from './cx';

export interface DataTableColumn<T> {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  /** When provided the column becomes sortable. */
  sortValue?: (row: T) => string | number;
}

export interface DataTableProps<T> {
  columns: Array<DataTableColumn<T>>;
  rows: T[];
  getRowId: (row: T) => string;
  /** Minimal table width inside the internal horizontal scroll wrapper, px. */
  minWidth?: number;
  caption?: string;
  emptyMessage?: ReactNode;
  ariaLabel?: string;
  /** Whole-row click (rows keep keyboard access through their inner links). */
  onRowClick?: (row: T) => void;
}

type SortState = { key: string; direction: 'asc' | 'desc' } | null;

export function DataTable<T>({
  columns,
  rows,
  getRowId,
  minWidth,
  caption,
  emptyMessage,
  ariaLabel,
  onRowClick,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<SortState>(null);

  const sortedRows = useMemo(() => {
    if (!sort) {
      return rows;
    }
    const column = columns.find((entry) => entry.key === sort.key);
    if (!column?.sortValue) {
      return rows;
    }
    const factor = sort.direction === 'asc' ? 1 : -1;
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
        return { key, direction: 'asc' };
      }
      if (current.direction === 'asc') {
        return { key, direction: 'desc' };
      }
      return null;
    });
  };

  return (
    <div
      className="table-wrap"
      style={minWidth ? ({ '--table-min': `${minWidth}px` } as CSSProperties) : undefined}
    >
      <table aria-label={ariaLabel}>
        {caption ? <caption className="muted">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((column) => {
              const isSorted = sort?.key === column.key;
              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={
                    isSorted
                      ? sort!.direction === 'asc'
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
                      className={cx('sort', isSorted && 'active')}
                      onClick={() => toggleSort(column.key)}
                    >
                      {column.header}
                      {isSorted ? (sort!.direction === 'asc' ? ' ↑' : ' ↓') : ''}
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
              <td colSpan={columns.length}>{emptyMessage ?? <span className="empty" />}</td>
            </tr>
          ) : (
            sortedRows.map((row) => (
              <tr
                key={getRowId(row)}
                className={cx(onRowClick && 'clickable')}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
              >
                {columns.map((column) => (
                  <td key={column.key}>{column.render ? column.render(row) : null}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
