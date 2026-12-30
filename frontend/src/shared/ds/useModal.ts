import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Метка «Escape уже обработан верхним слоем». Вложенные слои (меню адресатов
 * поверх полноэкранного чата и т. п.) ставят её в фазе захвата; модальная
 * панель, увидев метку, не закрывается в этом же нажатии.
 */
const ESCAPE_HANDLED = '__apptrekEscapeHandled';

type EscapeHandledEvent = KeyboardEvent & { __apptrekEscapeHandled?: boolean };

/** Помечает Escape обработанным верхним слоем (для вложенных меню/попапов). */
export function markEscapeHandled(event: KeyboardEvent): void {
  (event as EscapeHandledEvent)[ESCAPE_HANDLED] = true;
}

/**
 * Общее поведение модальных панелей (Dialog/Drawer): при открытии запоминается
 * элемент, бывший в фокусе, фокус переносится внутрь, Tab циклически ходит по
 * панели, Escape закрывает, при закрытии фокус возвращается на место.
 */
export function useModal(
  open: boolean,
  onClose: () => void,
): RefObject<HTMLDivElement> {
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // onClose читается через ref: новая ссылка от родителя не должна
  // перезапускать эффект и красть фокус у поля ввода.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      return;
    }
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const focusables = panel
      ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
      : [];
    (focusables[0] ?? panel)?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Верхний слой (меню адресатов и т. п.) уже закрылся по этому
        // нажатию: оставляем модальную панель открытой — следующий Escape
        // закроет её.
        if ((event as EscapeHandledEvent)[ESCAPE_HANDLED] || event.defaultPrevented) {
          return;
        }
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      const currentPanel = panelRef.current;
      if (event.key !== 'Tab' || !currentPanel) {
        return;
      }
      const items = Array.from(
        currentPanel.querySelectorAll<HTMLElement>(FOCUSABLE),
      );
      if (items.length === 0) {
        event.preventDefault();
        currentPanel.focus();
        return;
      }
      const activeIndex = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey) {
        if (activeIndex <= 0) {
          event.preventDefault();
          items[items.length - 1].focus();
        }
        return;
      }
      if (activeIndex === items.length - 1 || activeIndex === -1) {
        event.preventDefault();
        items[0].focus();
      }
    };

    // Фаза всплытия: вложенные меню (они вешают Escape в фазе захвата и
    // регистрируются позже) обрабатывают нажатие раньше и помечают событие.
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      restoreRef.current?.focus();
      restoreRef.current = null;
    };
  }, [open]);

  return panelRef;
}
