import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button, IconButton } from './Button';

describe('Button', () => {
  it('renders variant and size classes with default type="button"', () => {
    render(
      <>
        <Button variant="primary" size="sm">
          Сохранить
        </Button>
        <Button variant="secondary" size="md">
          Отправить
        </Button>
        <Button variant="ghost" size="lg">
          Отмена
        </Button>
        <Button variant="danger">Удалить</Button>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Сохранить' })).toHaveClass(
      'ds-btn',
      'ds-btn--primary',
      'ds-btn--sm',
    );
    expect(screen.getByRole('button', { name: 'Отправить' })).toHaveClass(
      'ds-btn--secondary',
      'ds-btn--md',
    );
    expect(screen.getByRole('button', { name: 'Отмена' })).toHaveClass(
      'ds-btn--ghost',
      'ds-btn--lg',
    );
    expect(screen.getByRole('button', { name: 'Удалить' })).toHaveClass(
      'ds-btn--danger',
      'ds-btn--md',
    );
    expect(screen.getByRole('button', { name: 'Сохранить' })).toHaveAttribute(
      'type',
      'button',
    );
  });

  it('calls onClick on click', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Нажать</Button>);
    await user.click(screen.getByRole('button', { name: 'Нажать' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('is disabled and marked busy while pending, text stays visible', () => {
    render(
      <Button pending>
        <span>Сохранение</span>
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Сохранение' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button.querySelector('.ds-spinner')).toBeInTheDocument();
    expect(screen.getByText('Сохранение')).toBeInTheDocument();
  });

  it('renders leading and trailing icons', () => {
    render(
      <Button icon={<span data-testid="lead" />} iconRight={<span data-testid="trail" />}>
        Текст
      </Button>,
    );
    expect(screen.getByTestId('lead')).toBeInTheDocument();
    expect(screen.getByTestId('trail')).toBeInTheDocument();
  });
});

describe('IconButton', () => {
  it('exposes aria-label and title from label prop', () => {
    render(
      <IconButton label="Закрыть">
        <span aria-hidden="true" />
      </IconButton>,
    );
    const button = screen.getByRole('button', { name: 'Закрыть' });
    expect(button).toHaveAttribute('title', 'Закрыть');
    expect(button).toHaveClass('ds-icon-btn', 'ds-icon-btn--ghost', 'ds-icon-btn--md');
  });

  it('applies size classes', () => {
    render(<IconButton label="Меню" size="sm" />);
    expect(screen.getByRole('button', { name: 'Меню' })).toHaveClass(
      'ds-icon-btn--sm',
    );
  });
});
