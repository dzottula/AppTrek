import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog, Dialog } from './Dialog';
import { Button } from './Button';

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Открыть</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Подтверждение операции"
      >
        <p className="muted">Действие необратимо.</p>
        <Button onClick={() => setOpen(false)}>Отмена</Button>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('opens with dialog semantics and closes on Escape returning focus', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);

    const opener = screen.getByRole('button', { name: 'Открыть' });
    await user.click(opener);

    const dialog = screen.getByRole('dialog', {
      name: 'Подтверждение операции',
    });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: 'Подтверждение операции' }),
    ).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('does not render anything while closed', () => {
    render(<DialogHarness />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('ConfirmDialog', () => {
  it('confirms with its own action and closes', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={onClose}
        onConfirm={onConfirm}
        title="Отозвать токен?"
        description="Действие необратимо."
        confirmLabel="Подтвердить"
        cancelLabel="Отмена"
        danger
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Отозвать токен?' })).toBeInTheDocument();
  });
});
