import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../ui/cx';
import { markEscapeHandled } from './useModal';

export interface MenuItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuProps {
  /** Доступное имя кнопки-триггера и самого меню. */
  label: string;
  /** Содержимое кнопки-триггера (текст, аватар, иконка). */
  trigger: ReactNode;
  items: MenuItem[];
  align?: 'start' | 'end';
  className?: string;
  triggerClassName?: string;
  disabled?: boolean;
}

/**
 * Popover-меню (role="menu"): кнопка-триггер с aria-haspopup/aria-expanded,
 * пункты role="menuitem" с roving-фокусом (стрелки, Home/End), Escape
 * закрывает верхний слой и возвращает фокус на триггер, клик снаружи и
 * прокрутка закрывают меню. Слой рендерится порталом с fixed-позицией.
 */
export function Menu({
  label,
  trigger,
  items,
  align = 'end',
  className,
  triggerClassName,
  disabled,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setPos(null);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const triggerEl = triggerRef.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl) {
      return;
    }
    const rect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    let top = rect.bottom + 4;
    if (top + menuRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - 4 - menuRect.height);
    }
    let left = align === 'start' ? rect.left : rect.right - menuRect.width;
    left = Math.max(8, Math.min(left, window.innerWidth - menuRect.width - 8));
    // pos выставляется один раз на открытие; эффект не перезапускается от pos.
    setPos({ top, left });
    const first = menuEl.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled])',
    );
    first?.focus();
  }, [open, align]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      // Верхний слой: помечаем событие, чтобы модальная панель под меню
      // не закрылась тем же нажатием.
      event.preventDefault();
      markEscapeHandled(event);
      close(true);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      close(false);
    };
    const onViewportChange = () => close(false);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, close]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const nodes = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ) ?? [],
    );
    if (nodes.length === 0) {
      return;
    }
    const index = nodes.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      nodes[(index + 1) % nodes.length].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      nodes[(index - 1 + nodes.length) % nodes.length].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      nodes[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      nodes[nodes.length - 1].focus();
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  return (
    <span className={cx('ds-menu-wrap', className)}>
      <button
        ref={triggerRef}
        type="button"
        className={cx('ds-menu-trigger', triggerClassName)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {trigger}
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label={label}
              className="ds ds-menu"
              style={{
                top: pos?.top ?? 0,
                left: pos?.left ?? 0,
                visibility: pos ? 'visible' : 'hidden',
              }}
              onKeyDown={handleMenuKeyDown}
            >
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={item.disabled}
                  className={cx('ds-menu-item', item.danger && 'ds-menu-item--danger')}
                  onClick={() => {
                    close(false);
                    item.onSelect();
                  }}
                >
                  {item.icon ? (
                    <span className="ds-menu-item-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                  ) : null}
                  <span className="ds-menu-item-label">{item.label}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}

export interface PopoverProps {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  align?: 'start' | 'end';
  className?: string;
  triggerClassName?: string;
  /** Ширина слоя, px. */
  width?: number;
}

/**
 * Поповер с произвольным содержимым: тот же слой и клавиатурное поведение,
 * что у Menu (Escape закрывает верхний слой и возвращает фокус на триггер,
 * клик снаружи закрывает).
 */
export function Popover({
  label,
  trigger,
  children,
  align = 'start',
  className,
  triggerClassName,
  width,
}: PopoverProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const layerId = useId();

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setPos(null);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const triggerEl = triggerRef.current;
    const layerEl = layerRef.current;
    if (!triggerEl || !layerEl) {
      return;
    }
    const rect = triggerEl.getBoundingClientRect();
    const layerRect = layerEl.getBoundingClientRect();
    let top = rect.bottom + 4;
    if (top + layerRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - 4 - layerRect.height);
    }
    let left = align === 'start' ? rect.left : rect.right - layerRect.width;
    left = Math.max(8, Math.min(left, window.innerWidth - layerRect.width - 8));
    setPos({ top, left });
  }, [open, align]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      markEscapeHandled(event);
      close(true);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (layerRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      close(false);
    };
    const onViewportChange = () => close(false);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, close]);

  return (
    <span className={cx('ds-menu-wrap', className)}>
      <button
        ref={triggerRef}
        type="button"
        className={cx('ds-menu-trigger', triggerClassName)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? layerId : undefined}
        aria-label={label}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        {trigger}
      </button>
      {open
        ? createPortal(
            <div
              ref={layerRef}
              id={layerId}
              role="dialog"
              aria-label={label}
              className="ds ds-menu ds-popover"
              style={{
                top: pos?.top ?? 0,
                left: pos?.left ?? 0,
                width: width ? `${width}px` : undefined,
                visibility: pos ? 'visible' : 'hidden',
              }}
            >
              {children}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
