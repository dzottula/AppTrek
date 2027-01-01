import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from './Button';

describe('Button', () => {
  it('defaults to type="button" and renders its content', () => {
    render(<Button>Сохранить</Button>);
    const button = screen.getByRole('button', { name: 'Сохранить' });
    expect(button).toHaveAttribute('type', 'button');
  });

  it('is disabled and marked busy while pending', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button pending onClick={onClick}>
        Сохранить
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Сохранить' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not fire clicks when disabled', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Отправить
      </Button>,
    );
    await user.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('renders variant classes and submit type on demand', () => {
    render(
      <>
        <Button variant="primary">a</Button>
        <Button variant="danger">b</Button>
        <Button variant="ghost">c</Button>
        <Button type="submit">d</Button>
      </>,
    );
    expect(screen.getByRole('button', { name: 'a' })).toHaveClass('ds-btn--primary');
    expect(screen.getByRole('button', { name: 'b' })).toHaveClass('ds-btn--danger');
    expect(screen.getByRole('button', { name: 'c' })).toHaveClass('ds-btn--ghost');
    expect(screen.getByRole('button', { name: 'd' })).toHaveAttribute('type', 'submit');
  });
});
