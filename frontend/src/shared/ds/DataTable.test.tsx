import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, type DataTableColumn } from './DataTable';

interface Row {
  id: string;
  name: string;
  score: number;
}

const rows: Row[] = [
  { id: 'r1', name: 'alice', score: 2 },
  { id: 'r2', name: 'bob', score: 1 },
];

const columns: DataTableColumn<Row>[] = [
  {
    key: 'name',
    header: 'Имя',
    render: (row) => row.name,
    sortValue: (row) => row.name,
  },
  {
    key: 'score',
    header: 'Балл',
    render: (row) => row.score,
    sortValue: (row) => row.score,
    align: 'right',
  },
];

describe('DataTable', () => {
  it('exposes aria-label and renders rows', () => {
    render(<DataTable columns={columns} rows={rows} rowKey={(row) => row.id} ariaLabel="Участники" />);
    const table = screen.getByRole('table', { name: 'Участники' });
    expect(table).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.getByRole('cell', { name: 'alice' })).toBeInTheDocument();
  });

  it('sorts by a sortable header and reports aria-sort', async () => {
    const user = userEvent.setup();
    render(<DataTable columns={columns} rows={rows} rowKey={(row) => row.id} ariaLabel="Участники" />);

    await user.click(screen.getByRole('button', { name: 'Имя' }));
    let bodyCells = screen.getAllByRole('cell', { name: /alice|bob/ });
    expect(bodyCells.map((cell) => cell.textContent)).toEqual(['alice', 'bob']);
    const nameHeader = screen.getByRole('columnheader', { name: /Имя/ });
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');

    await user.click(screen.getByRole('button', { name: /Имя/ }));
    bodyCells = screen.getAllByRole('cell', { name: /alice|bob/ });
    expect(bodyCells.map((cell) => cell.textContent)).toEqual(['bob', 'alice']);
    expect(screen.getByRole('columnheader', { name: /Имя/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('shows emptyText for no rows', () => {
    render(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        ariaLabel="Участники"
        emptyText="Список пуст"
      />,
    );
    expect(screen.getByText('Список пуст')).toBeInTheDocument();
  });

  it('shows the default empty text', () => {
    render(<DataTable columns={columns} rows={[]} rowKey={(row) => row.id} ariaLabel="Участники" />);
    expect(screen.getByText('Нет данных')).toBeInTheDocument();
  });

  it('calls onRowClick when a row is clicked', async () => {
    const user = userEvent.setup();
    const onRowClick = vi.fn();
    render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        ariaLabel="Участники"
        onRowClick={onRowClick}
      />,
    );
    await user.click(screen.getByRole('cell', { name: 'bob' }));
    expect(onRowClick).toHaveBeenCalledWith(rows[1]);
  });
});
