import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HelpHint } from './HelpHint';

describe('HelpHint', () => {
  it('has an accessible name and starts closed', () => {
    render(<HelpHint text="L0 — простая карточка" />);
    const hint = screen.getByRole('button', { name: 'L0 — простая карточка' });
    expect(hint).toHaveAttribute('aria-expanded', 'false');
    expect(hint).toHaveClass('ds-help');
  });

  it('opens on hover and closes on mouse leave', async () => {
    const user = userEvent.setup();
    render(<HelpHint text="Пояснение поля" />);
    const hint = screen.getByRole('button', { name: 'Пояснение поля' });
    await user.hover(hint);
    expect(hint).toHaveAttribute('aria-expanded', 'true');
    expect(hint).toHaveClass('is-open');
    await user.unhover(hint);
    expect(hint).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens on keyboard focus and closes on blur', async () => {
    const user = userEvent.setup();
    render(<HelpHint text="Пояснение поля" />);
    await user.tab();
    const hint = screen.getByRole('button', { name: 'Пояснение поля' });
    expect(hint).toHaveFocus();
    expect(hint).toHaveAttribute('aria-expanded', 'true');
    await user.tab();
    expect(hint).not.toHaveFocus();
    expect(hint).toHaveAttribute('aria-expanded', 'false');
  });

  it('toggles on click and closes on Escape', async () => {
    const user = userEvent.setup();
    render(<HelpHint text="Пояснение поля" />);
    const hint = screen.getByRole('button', { name: 'Пояснение поля' });
    await user.click(hint);
    expect(hint).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Пояснение поля');
    await user.keyboard('{Escape}');
    expect(hint).toHaveAttribute('aria-expanded', 'false');
    expect(hint).not.toHaveFocus();
  });
});
