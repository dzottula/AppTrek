import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToastProvider, useToast, type ToastOptions } from './Toast';

function TestToast({ options }: { options: ToastOptions }) {
  const { toast } = useToast();
  return (
    <button type="button" onClick={() => toast(options)}>
      Показать
    </button>
  );
}

function renderToast(options: ToastOptions) {
  return render(
    <ToastProvider>
      <TestToast options={options} />
    </ToastProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
});

// Fake-таймеры несовместимы с user-event в этих тестах: клики делаем
// синхронным fireEvent, ход времени — через act(vi.advanceTimersByTime).
describe('Toast', () => {
  it('shows a status toast with text and a close button', () => {
    renderToast({ message: 'Готово', tone: 'success' });
    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByRole('status')).toHaveTextContent('Готово');
    expect(screen.getByRole('status')).toHaveClass('ds-toast--success');
    expect(
      screen.getByRole('button', { name: 'Закрыть уведомление' }),
    ).toBeInTheDocument();
    // регион тостов несёт класс .ds — область токенов дизайн-системы
    expect(screen.getByRole('status').closest('.ds-toast-region')).toHaveClass(
      'ds',
    );
  });

  it('auto-hides success after 3000 ms and supports manual close', () => {
    vi.useFakeTimers();
    renderToast({ message: 'Готово', tone: 'success' });
    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));
    expect(screen.getByRole('status')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Закрыть уведомление' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(screen.getByRole('status')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('keeps an error toast until closed manually', () => {
    vi.useFakeTimers();
    renderToast({ message: 'Сбой сохранения', tone: 'error' });
    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Сбой сохранения');

    fireEvent.click(screen.getByRole('button', { name: 'Закрыть уведомление' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('explicit timeout overrides the tone default', () => {
    vi.useFakeTimers();
    renderToast({ message: 'Скоро', tone: 'success', timeout: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));
    expect(screen.getByRole('status')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
