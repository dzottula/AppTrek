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

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      restoreRef.current?.focus();
      restoreRef.current = null;
    };
  }, [open]);

  return panelRef;
}
