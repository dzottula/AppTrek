import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Avatar } from './Avatar';

const PORTRAIT_A = '/portraits/p01.webp';
const PORTRAIT_B = '/portraits/p02.webp';

describe('Avatar', () => {
  it('renders a monogram with role and accessible name when no portrait is given', () => {
    render(<Avatar name="Мария Петрова" />);
    const avatar = screen.getByRole('img', { name: 'Мария Петрова' });
    expect(avatar).toHaveAttribute('title', 'Мария Петрова');
    expect(avatar.textContent).toBe('МП');
    const mono = avatar.querySelector('.ds-avatar-mono') as HTMLElement | null;
    expect(mono?.style.backgroundColor).not.toBe('');
    expect(avatar.querySelector('img')).toBeNull();
  });

  it('renders the portrait image and no initials when a portrait is given', () => {
    render(<Avatar name="Мария Петрова" portrait={PORTRAIT_A} />);
    const avatar = screen.getByRole('img', { name: 'Мария Петрова' });
    expect(avatar).toHaveClass('ds-avatar');
    const img = avatar.querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', PORTRAIT_A);
    expect(img).toHaveAttribute('alt', '');
    expect(avatar.textContent).toBe('');
    expect(avatar.querySelector('.ds-avatar-mono')).toBeNull();
  });

  it('keeps size classes in portrait mode', () => {
    render(<Avatar name="Мария Петрова" size={30} portrait={PORTRAIT_A} />);
    expect(screen.getByRole('img', { name: 'Мария Петрова' })).toHaveClass(
      'ds-avatar--30',
    );
  });

  it('falls back to the monogram when the portrait fails to load', () => {
    render(<Avatar name="Мария Петрова" portrait={PORTRAIT_A} />);
    const img = screen
      .getByRole('img', { name: 'Мария Петрова' })
      .querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img as HTMLElement);

    const avatar = screen.getByRole('img', { name: 'Мария Петрова' });
    expect(avatar.querySelector('img')).toBeNull();
    expect(avatar.textContent).toBe('МП');
    expect(
      (avatar.querySelector('.ds-avatar-mono') as HTMLElement | null)?.style
        .backgroundColor,
    ).not.toBe('');
  });

  it('retries the image when the portrait changes after a failure', () => {
    const { rerender } = render(
      <Avatar name="Мария Петрова" portrait={PORTRAIT_A} />,
    );
    const img = screen
      .getByRole('img', { name: 'Мария Петрова' })
      .querySelector('img');
    fireEvent.error(img as HTMLElement);
    expect(
      screen.getByRole('img', { name: 'Мария Петрова' }).querySelector('img'),
    ).toBeNull();

    rerender(<Avatar name="Мария Петрова" portrait={PORTRAIT_B} />);
    const retry = screen
      .getByRole('img', { name: 'Мария Петрова' })
      .querySelector('img');
    expect(retry).not.toBeNull();
    expect(retry).toHaveAttribute('src', PORTRAIT_B);
  });
});
