import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Tabs, type TabsItem } from './Tabs';

const items: TabsItem[] = [
  { id: 'a', label: 'Одно' },
  { id: 'b', label: 'Два' },
  { id: 'c', label: 'Три' },
];

/** Управляемый харнес: значение вкладки реально обновляется от onChange. */
function TabsHarness({ onChange }: { onChange: (id: string) => void }) {
  const [value, setValue] = useState('a');
  return (
    <Tabs
      items={items}
      value={value}
      onChange={(id) => {
        setValue(id);
        onChange(id);
      }}
      ariaLabel="Разделы"
    >
      Панель
    </Tabs>
  );
}

describe('Tabs', () => {
  it('marks the active tab with aria-selected and roving tabIndex', () => {
    render(
      <Tabs items={items} value="b" onChange={vi.fn()} ariaLabel="Разделы">
        Панель
      </Tabs>,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);
    expect(tabs[1]).toHaveAttribute('tabindex', '0');
    expect(tabs[0]).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Панель');
  });

  it('tabpanel is labelled by the active tab', () => {
    render(<Tabs items={items} value="a" onChange={vi.fn()} ariaLabel="Разделы" />);
    const panel = screen.getByRole('tabpanel');
    const labelledBy = panel.getAttribute('aria-labelledby') ?? '';
    expect(document.getElementById(labelledBy)).toHaveTextContent('Одно');
  });

  it('click changes the tab', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Tabs items={items} value="a" onChange={onChange} ariaLabel="Разделы" />);
    await user.click(screen.getByRole('tab', { name: 'Два' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('ArrowRight/ArrowLeft cycle with focus and onChange', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TabsHarness onChange={onChange} />);
    const first = screen.getByRole('tab', { name: 'Одно' });
    first.focus();

    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('b');
    expect(screen.getByRole('tab', { name: 'Два' })).toHaveFocus();

    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('a');
    expect(first).toHaveFocus();

    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('c');
    expect(screen.getByRole('tab', { name: 'Три' })).toHaveFocus();
  });

  it('Home/End jump to the first/last tab', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TabsHarness onChange={onChange} />);
    screen.getByRole('tab', { name: 'Одно' }).focus();
    await user.keyboard('{End}');
    expect(onChange).toHaveBeenLastCalledWith('c');
    expect(screen.getByRole('tab', { name: 'Три' })).toHaveFocus();
    await user.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('a');
    expect(screen.getByRole('tab', { name: 'Одно' })).toHaveFocus();
  });
});
