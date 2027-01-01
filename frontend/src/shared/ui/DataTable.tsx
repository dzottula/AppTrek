import type { ReactNode } from 'react';
import {
  DataTable as DsDataTable,
  type DataTableColumn as DsDataTableColumn,
} from '../ds/DataTable';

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

/** Слой совместимости: таблица дизайн-системы (скролл только внутри обёртки). */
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
  const dsColumns: Array<DsDataTableColumn<T>> = columns.map((column) => ({
    key: column.key,
    header: column.header,
    render: (row) => (column.render ? column.render(row) : null),
    sortValue: column.sortValue,
  }));
  return (
    <DsDataTable
      columns={dsColumns}
      rows={rows}
      rowKey={getRowId}
      ariaLabel={ariaLabel ?? caption ?? 'Таблица'}
      minWidth={minWidth}
      caption={caption}
      emptyText={emptyMessage}
      onRowClick={onRowClick}
    />
  );
}
