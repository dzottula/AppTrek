import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../../i18n';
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

function TonesHarness() {
  const { notify } = useToast();
  return (
    <button
      type="button"
      onClick={() => {
        notify('Успех', { tone: 'success' });
        notify('Инфо', { tone: 'info' });
        notify('Внимание', { tone: 'warning' });
      }}
    >
      Показать
    </button>
  );
}

// error без timeout держится до ручного закрытия; с явным timeout — исчезает.
function ErrorHarness() {
  const { notify } = useToast();
  return (
    <button
      type="button"
      onClick={() => {
        notify('Ошибка без тайминга', { tone: 'error' });
        notify('Ошибка с таймингом', { tone: 'error', timeout: 4000 });
      }}
    >
      Показать
    </button>
  );
}

function renderWithProvider(ui: ReactNode) {
  return render(<I18nProvider>{ui}</I18nProvider>);
}

describe('ToastProvider', () => {
  it('shows a toast and hides it after the timeout', async () => {
    const user = userEvent.setup();
    renderWithProvider(<ToastProvider><Harness options={{ timeout: 150 }} /></ToastProvider>);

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
    renderWithProvider(<ToastProvider><Harness /></ToastProvider>);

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
    renderWithProvider(
      <ToastProvider><Harness options={{ tone: 'success', timeout: 150 }} /></ToastProvider>,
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
    renderWithProvider(
      <ToastProvider>
        <Harness text="provider_unavailable: boom" options={{ tone: 'error', timeout: 150 }} />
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
    renderWithProvider(
      <ToastProvider>
        <Harness text="Квота почти исчерпана" options={{ tone: 'warning', timeout: 150 }} />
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
    renderWithProvider(
      <ToastProvider>
        <Harness text="Импорт начат" options={{ tone: 'info', timeout: 150 }} />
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
    renderWithProvider(<ToastProvider><DoubleHarness /></ToastProvider>);

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const first = screen.getByText('Первое уведомление').closest('.toast');
    const second = screen.getByText('Второе уведомление').closest('.toast');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.closest('.toast-region')).toBe(second?.closest('.toast-region'));
  });

  it('renders a second line as a separate smaller toast-detail element', async () => {
    const user = userEvent.setup();
    renderWithProvider(
      <ToastProvider>
        <Harness
          text={
            <>
              <span className="toast-line">Тест пройден · 12 ms</span>
              <span className="toast-detail">Найдено 5 моделей</span>
            </>
          }
          options={{ tone: 'success', timeout: 150 }}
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

describe('toast manual close', () => {
  it('gives the close button a localized accessible name', async () => {
    const user = userEvent.setup();
    renderWithProvider(<ToastProvider><Harness options={{ tone: 'error' }} /></ToastProvider>);

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    expect(
      screen.getByRole('button', { name: /Закрыть уведомление/ }),
    ).toBeInTheDocument();
  });

  it('closes only the targeted toast and leaves the other one', async () => {
    const user = userEvent.setup();
    renderWithProvider(<ToastProvider><DoubleHarness /></ToastProvider>);

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const firstToast = screen.getByText('Первое уведомление').closest('.toast') as HTMLElement;
    const secondToast = screen.getByText('Второе уведомление').closest('.toast') as HTMLElement;

    await user.click(
      within(firstToast).getByRole('button', { name: /Закрыть уведомление/ }),
    );

    expect(screen.queryByText('Первое уведомление')).not.toBeInTheDocument();
    expect(screen.getByText('Второе уведомление')).toBeInTheDocument();

    await user.click(
      within(secondToast).getByRole('button', { name: /Закрыть уведомление/ }),
    );

    expect(screen.queryByText('Второе уведомление')).not.toBeInTheDocument();
    expect(document.querySelector('.toast-region')?.children).toHaveLength(0);
  });

  it('closes a toast from the keyboard', async () => {
    const user = userEvent.setup();
    renderWithProvider(
      <ToastProvider>
        <Harness text="Ошибка сохранения" options={{ tone: 'error' }} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const close = screen.getByRole('button', { name: /Закрыть уведомление/ });
    await user.tab();
    expect(close).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(screen.queryByText('Ошибка сохранения')).not.toBeInTheDocument();
  });

  it('survives repeated close attempts on an already removed toast', async () => {
    const user = userEvent.setup();
    renderWithProvider(<ToastProvider><Harness options={{ tone: 'warning' }} /></ToastProvider>);

    await user.click(screen.getByRole('button', { name: 'Показать' }));

    const close = screen.getByRole('button', { name: /Закрыть уведомление/ });
    await user.click(close);
    expect(screen.queryByText('Сохранено')).not.toBeInTheDocument();

    // Кнопка уже удалена из DOM; повторные клики не должны ломать провайдер.
    expect(() => {
      fireEvent.click(close);
      fireEvent.click(close);
    }).not.toThrow();
    expect(screen.getByRole('button', { name: 'Показать' })).toBeInTheDocument();
  });
});

describe('toast auto-hide timings', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Fake-таймеры несовместимы с user-event в этих тестах: клики делаем
  // синхронным fireEvent, ход времени — через act(vi.advanceTimersByTime).
  it('hides success/info/warning toasts after their tone defaults', () => {
    vi.useFakeTimers();
    renderWithProvider(<ToastProvider><TonesHarness /></ToastProvider>);

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByText('Успех')).toBeInTheDocument();
    expect(screen.getByText('Инфо')).toBeInTheDocument();
    expect(screen.getByText('Внимание')).toBeInTheDocument();

    // success — 3000 мс; info и warning ещё видны.
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.queryByText('Успех')).not.toBeInTheDocument();
    expect(screen.getByText('Инфо')).toBeInTheDocument();
    expect(screen.getByText('Внимание')).toBeInTheDocument();

    // info — 4000 мс; warning ещё виден.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('Инфо')).not.toBeInTheDocument();
    expect(screen.getByText('Внимание')).toBeInTheDocument();

    // warning — 6000 мс.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByText('Внимание')).not.toBeInTheDocument();
  });

  it('keeps the neutral 2600 ms default for a toast without tone', () => {
    vi.useFakeTimers();
    renderWithProvider(<ToastProvider><Harness /></ToastProvider>);

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    act(() => {
      vi.advanceTimersByTime(2600);
    });
    expect(screen.queryByText('Сохранено')).not.toBeInTheDocument();
  });

  it('keeps an error toast until manual close and hides one with an explicit timeout', () => {
    vi.useFakeTimers();
    renderWithProvider(<ToastProvider><ErrorHarness /></ToastProvider>);

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    act(() => {
      vi.advanceTimersByTime(8000);
    });
    // error без timeout не исчезает; с явным timeout — исчез по таймеру.
    expect(screen.getByText('Ошибка без тайминга')).toBeInTheDocument();
    expect(screen.queryByText('Ошибка с таймингом')).not.toBeInTheDocument();

    fireEvent.click(
      screen
        .getByText('Ошибка без тайминга')
        .closest('.toast')!
        .querySelector('.toast-close')!,
    );
    expect(screen.queryByText('Ошибка без тайминга')).not.toBeInTheDocument();
  });

  it('clears the auto-hide timer when a toast is closed manually', () => {
    vi.useFakeTimers();
    renderWithProvider(
      <ToastProvider>
        <Harness text="Импорт начат" options={{ tone: 'info' }} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));

    fireEvent.click(screen.getByRole('button', { name: /Закрыть уведомление/ }));
    expect(screen.queryByText('Импорт начат')).not.toBeInTheDocument();

    // Таймер очищен: прошедшее время ничего не возвращает и не ломает.
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(8000);
      });
    }).not.toThrow();
    expect(screen.queryByText('Импорт начат')).not.toBeInTheDocument();
  });

  it('clears remaining timers when the provider unmounts', () => {
    vi.useFakeTimers();
    const { unmount } = renderWithProvider(
      <ToastProvider>
        <Harness text="Импорт начат" options={{ tone: 'info' }} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Показать' }));
    expect(screen.getByText('Импорт начат')).toBeInTheDocument();

    unmount();
    // Таймеры очищены при размонтировании: истечение времени не ломает
    // и не пытается обновить снятый с рендера провайдер.
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(8000);
      });
    }).not.toThrow();
    expect(document.querySelectorAll('.toast-region')).toHaveLength(0);
  });
});
