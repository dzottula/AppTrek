import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from './Button';
import { Dialog } from './Dialog';

function DialogHarness({ onConfirm }: { onConfirm?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Открыть</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Подтверждение операции"
        description="Действие необратимо."
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Отмена</Button>
            <Button variant="primary" onClick={onConfirm}>
              Подтвердить
            </Button>
          </>
        }
      >
        <p>Текст диалога</p>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('renders dialog semantics with a labelled title', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'Открыть' }));
    const dialog = screen.getByRole('dialog', { name: 'Подтверждение операции' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby') ?? '';
    expect(document.getElementById(labelledBy)).toHaveTextContent(
      'Подтверждение операции',
    );
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.querySelector('.ds-overlay')).not.toBeNull();
    // корень портала несёт класс .ds — область токенов дизайн-системы
    expect(dialog.closest('.ds')).not.toBeNull();
  });

  it('renders nothing while closed', () => {
    render(
      <Dialog open={false} onClose={vi.fn()} title="Заголовок">
        Контент
      </Dialog>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('moves focus inside on open and back on Escape close', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole('button', { name: 'Открыть' });
    await user.click(opener);

    const dialog = screen.getByRole('dialog');
    const inside = document.activeElement;
    expect(inside).not.toBeNull();
    expect(dialog.contains(inside)).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('closes on overlay click and via the close button', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'Открыть' }));

    await user.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Открыть' }));
    await user.click(document.querySelector('.ds-overlay')!);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('wraps focus: Tab on the last element returns to the first', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'Открыть' }));

    const dialog = screen.getByRole('dialog');
    const buttons = Array.from(dialog.querySelectorAll('button'));
    buttons[buttons.length - 1].focus();
    expect(buttons[buttons.length - 1]).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('button', { name: 'Закрыть' })).toHaveFocus();
  });
});
