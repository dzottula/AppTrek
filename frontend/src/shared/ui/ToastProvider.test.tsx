import { describe, it, expect } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider, useToast, type ToastOptions } from './ToastProvider';

function Harness({
  text = 'Сохранено',
  options,
}: {
  text?: ReactNode;
  options?: ToastOptions;
} = {}) {
  const { notify } = useToast();
  return (
    <button type="button" onClick={() => notify(text, options)}>
      Показать
    </button>
  );
}

function DoubleHarness() {
  const { notify } = useToast();
  return (
    <button
      type="button"
      onClick={() => {
        notify('Первое уведомление', { tone: 'info' });
        notify('Второе уведомление', { tone: 'warning' });
      }}
    >
      Показать
    </button>
  );
}

describe('ToastProvider', () => {
  it('shows a toast and hides it after the timeout', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness options={{ timeout: 60 }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const region = screen.getByText('Сохранено');
    expect(region).toBeInTheDocument();
    expect(region.closest('.toast-region')).toHaveAttribute('aria-live', 'polite');

    await waitFor(() =>
      expect(screen.queryByText('Сохранено')).not.toBeInTheDocument(),
    );
  });

  it('keeps a plain notify neutral (no tone class)', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByText('Сохранено').closest('.toast')).toHaveClass('toast');
    expect(screen.getByText('Сохранено').closest('.toast')).not.toHaveClass(
      'toast-success',
    );
    expect(screen.getByText('Сохранено').closest('.toast')).not.toHaveClass(
      'toast-error',
    );
  });

  it('marks a success toast with the toast-success tone class', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness options={{ tone: 'success', timeout: 60 }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByText('Сохранено').closest('.toast')).toHaveClass(
      'toast-success',
    );

    await waitFor(() =>
      expect(screen.queryByText('Сохранено')).not.toBeInTheDocument(),
    );
  });

  it('marks an error toast with the toast-error tone class', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness text="provider_unavailable: boom" options={{ tone: 'error', timeout: 60 }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const toast = screen.getByText('provider_unavailable: boom').closest('.toast');
    expect(toast).toHaveClass('toast-error');

    await waitFor(() =>
      expect(screen.queryByText('provider_unavailable: boom')).not.toBeInTheDocument(),
    );
  });

  it('marks a warning toast with the toast-warning tone class', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness text="Квота почти исчерпана" options={{ tone: 'warning', timeout: 60 }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByText('Квота почти исчерпана').closest('.toast')).toHaveClass(
      'toast-warning',
    );

    await waitFor(() =>
      expect(screen.queryByText('Квота почти исчерпана')).not.toBeInTheDocument(),
    );
  });

  it('marks an info toast with the toast-info tone class', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness text="Импорт начат" options={{ tone: 'info', timeout: 60 }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByText('Импорт начат').closest('.toast')).toHaveClass(
      'toast-info',
    );

    await waitFor(() =>
      expect(screen.queryByText('Импорт начат')).not.toBeInTheDocument(),
    );
  });

  it('stacks simultaneous toasts in the same toast-region', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <DoubleHarness />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const first = screen.getByText('Первое уведомление').closest('.toast');
    const second = screen.getByText('Второе уведомление').closest('.toast');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.closest('.toast-region')).toBe(second?.closest('.toast-region'));
  });

  it('renders a second line as a separate smaller toast-detail element', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Harness
          text={
            <>
              <span className="toast-line">Тест пройден · 12 ms</span>
              <span className="toast-detail">Найдено 5 моделей</span>
            </>
          }
          options={{ tone: 'success', timeout: 60 }}
        />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const toast = screen.getByText('Тест пройден · 12 ms').closest('.toast');
    expect(toast).not.toBeNull();
    const detail = within(toast as HTMLElement).getByText('Найдено 5 моделей');
    expect(detail).toHaveClass('toast-detail');
  });
});
