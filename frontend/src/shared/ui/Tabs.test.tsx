import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Tabs } from './Tabs';

function Harness() {
  const [active, setActive] = useState('all');
  return (
    <Tabs
      ariaLabel="Фильтр задач"
      tabs={[
        { id: 'all', label: 'Все' },
        { id: 'mine', label: 'Мои' },
        { id: 'done', label: 'Завершённые' },
      ]}
      active={active}
      onChange={setActive}
    />
  );
}

describe('Tabs', () => {
  it('exposes a tablist with selectable tabs', () => {
    render(<Harness />);
    const list = screen.getByRole('tablist', { name: 'Фильтр задач' });
    expect(list).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Все' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('tab', { name: 'Мои' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
  });

  it('switches the active tab on click', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const mine = screen.getByRole('tab', { name: 'Мои' });
    await user.click(mine);
    expect(mine).toHaveAttribute('aria-selected', 'true');
    expect(mine).toHaveClass('is-active');
    expect(screen.getByRole('tab', { name: 'Все' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
  });
});
