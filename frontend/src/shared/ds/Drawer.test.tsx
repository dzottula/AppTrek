import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from './Button';
import { Drawer } from './Drawer';

function DrawerHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Настройки</Button>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="Настройки проекта"
        footer={<Button onClick={() => setOpen(false)}>Готово</Button>}
      >
        <p>Содержимое шторки</p>
      </Drawer>
    </>
  );
}

describe('Drawer', () => {
  it('renders a right-side dialog with modal semantics', () => {
    render(
      <Drawer open onClose={vi.fn()} title="Настройки проекта">
        Содержимое
      </Drawer>,
    );
    const drawer = screen.getByRole('dialog', { name: 'Настройки проекта' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');
    expect(drawer).toHaveClass('ds-drawer');
    expect(document.querySelector('.ds-overlay--drawer')).not.toBeNull();
    // корень портала несёт класс .ds — область токенов дизайн-системы
    expect(drawer.closest('.ds')).not.toBeNull();
  });

  it('renders nothing while closed', () => {
    render(<Drawer open={false} onClose={vi.fn()} title="Настройки" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes on Escape, close button and returns focus', async () => {
    const user = userEvent.setup();
    render(<DrawerHarness />);
    const opener = screen.getByRole('button', { name: 'Настройки' });
    await user.click(opener);

    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();

    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});

describe('Drawer: немодальная панель и шапка с действиями', () => {
  it('renders a non-modal side panel without overlay, aria-modal and focus capture', () => {
    render(
      <>
        <button type="button">Снаружи</button>
        <Drawer
          open
          modal={false}
          onClose={vi.fn()}
          title="Задача"
          actions={<button type="button">Развернуть</button>}
        >
          <input aria-label="Поле" />
        </Drawer>
      </>,
    );
    const panel = screen.getByRole('complementary', { name: 'Задача' });
    expect(panel).toHaveClass('ds-drawer', 'ds-drawer--panel');
    expect(panel).not.toHaveAttribute('aria-modal');
    expect(document.querySelector('.ds-overlay')).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Развернуть' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Закрыть' })).toBeInTheDocument();
    // Рабочая область остаётся доступной: фокус не перехвачен при открытии.
    const outside = screen.getByRole('button', { name: 'Снаружи' });
    outside.focus();
    expect(outside).toHaveFocus();
  });

  it('supports the expanded state and can hide the built-in close button', () => {
    render(<Drawer open modal={false} expanded hideClose title="Чат" onClose={vi.fn()} />);
    const panel = screen.getByRole('complementary', { name: 'Чат' });
    expect(panel).toHaveClass('ds-drawer--expanded');
    expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();
  });
});
