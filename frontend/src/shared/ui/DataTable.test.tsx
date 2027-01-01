import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, type DataTableColumn } from './DataTable';

interface Row {
  id: string;
  name: string;
  count: number;
}

const rows: Row[] = [
  { id: 'a', name: 'Бета', count: 3 },
  { id: 'b', name: 'Альфа', count: 11 },
  { id: 'c', name: 'Гамма', count: 1 },
];

const columns: Array<DataTableColumn<Row>> = [
  {
    key: 'name',
    header: 'Название',
    sortValue: (row) => row.name,
    render: (row) => row.name,
  },
  {
    key: 'count',
    header: 'Задачи',
    sortValue: (row) => row.count,
    render: (row) => String(row.count),
  },
];

describe('DataTable', () => {
  it('renders headers and rows', () => {
    render(<DataTable columns={columns} rows={rows} getRowId={(row) => row.id} ariaLabel="Проекты" />);
    expect(screen.getByRole('table', { name: 'Проекты' })).toBeInTheDocument();
    expect(screen.getByText('Альфа')).toBeInTheDocument();
    expect(screen.getByText('Бета')).toBeInTheDocument();
    expect(screen.getByText('Гамма')).toBeInTheDocument();
  });

  it('sorts ascending, then descending, then resets', async () => {
    const user = userEvent.setup();
    render(<DataTable columns={columns} rows={rows} getRowId={(row) => row.id} />);

    const nameHeader = screen.getByRole('button', { name: 'Название' });
    await user.click(nameHeader);
    expect(screen.getByRole('columnheader', { name: /Название/ })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    let cells = screen.getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells[0]).toBe('Альфа');

    await user.click(screen.getByRole('button', { name: /Название/ }));
    expect(screen.getByRole('columnheader', { name: /Название/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    cells = screen.getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells[0]).toBe('Гамма');

    await user.click(screen.getByRole('button', { name: /Название/ }));
    expect(screen.getByRole('columnheader', { name: /Название/ })).toHaveAttribute(
      'aria-sort',
      'none',
    );
  });

  it('wraps the table in an internally scrollable container with min width', () => {
    render(
      <DataTable columns={columns} rows={rows} getRowId={(row) => row.id} minWidth={720} />,
    );
    const wrapper = screen.getByRole('table').parentElement;
    expect(wrapper).toHaveClass('ds-table-wrap');
    expect(screen.getByRole('table')).toHaveStyle({ minWidth: '720px' });
  });

  it('shows an honest empty message for zero rows', () => {
    render(
      <DataTable
        columns={columns}
        rows={[]}
        getRowId={(row) => row.id}
        emptyMessage={<span className="empty">Нет записей</span>}
      />,
    );
    expect(screen.getByText('Нет записей')).toBeInTheDocument();
  });
});
