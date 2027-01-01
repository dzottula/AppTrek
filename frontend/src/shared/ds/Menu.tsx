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
import { Link } from 'react-router-dom';
import { cx } from '../ui/cx';
import { markEscapeHandled } from './useModal';

export interface MenuItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Текущий маршрут пункта-ссылки (aria-current="page" и подсветка). */
  active?: boolean;
  /** Внутренний маршрут SPA: пункт рендерится ссылкой react-router. */
  to?: string;
  /** Внешняя/обычная ссылка. */
  href?: string;
  onSelect?: () => void;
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
  /** Ширина слоя, px. */
  width?: number;
  disabled?: boolean;
}

/**
 * Popover-меню (role="menu"): кнопка-триггер с aria-haspopup/aria-expanded,
 * пункты role="menuitem" с roving-фокусом (стрелки, Home/End), Escape
 * закрывает верхний слой и возвращает фокус на триггер, клик снаружи и
 * прокрутка страницы закрывают меню. Слой рендерится порталом с fixed-позицией.
 */
export function Menu({
  label,
  trigger,
  items,
  align = 'end',
  className,
  triggerClassName,
  width,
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
    const first = menuEl.querySelector<HTMLElement>(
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
    const onScroll = (event: Event) => {
      // Прокрутка внутри самого слоя (длинное меню) его не закрывает.
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      close(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, close]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const nodes = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled])',
      ) ?? [],
    );
    if (nodes.length === 0) {
      return;
    }
    const index = nodes.indexOf(document.activeElement as HTMLElement);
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

  const select = (item: MenuItem) => {
    close(false);
    item.onSelect?.();
  };

  const itemClass = (item: MenuItem) =>
    cx(
      'ds-menu-item',
      item.danger && 'ds-menu-item--danger',
      item.active && 'is-active',
    );

  const itemBody = (item: MenuItem) => (
    <>
      {item.icon ? (
        <span className="ds-menu-item-icon" aria-hidden="true">
          {item.icon}
        </span>
      ) : null}
      <span className="ds-menu-item-label">{item.label}</span>
    </>
  );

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
                width: width ? `${width}px` : undefined,
                visibility: pos ? 'visible' : 'hidden',
              }}
              onKeyDown={handleMenuKeyDown}
            >
              {items.map((item) => {
                if (item.to) {
                  return (
                    <Link
                      key={item.id}
                      role="menuitem"
                      tabIndex={-1}
                      to={item.to}
                      className={itemClass(item)}
                      aria-current={item.active ? 'page' : undefined}
                      onClick={() => select(item)}
                    >
                      {itemBody(item)}
                    </Link>
                  );
                }
                if (item.href) {
                  return (
                    <a
                      key={item.id}
                      role="menuitem"
                      tabIndex={-1}
                      href={item.href}
                      className={itemClass(item)}
                      aria-current={item.active ? 'page' : undefined}
                      onClick={() => select(item)}
                    >
                      {itemBody(item)}
                    </a>
                  );
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    disabled={item.disabled}
                    className={itemClass(item)}
                    onClick={() => select(item)}
                  >
                    {itemBody(item)}
                  </button>
                );
              })}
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
  /**
   * Управляемое состояние слоя. Не задано — компонент сам помнит открытость.
   * Контроль нужен там, где слой должен остаться открытым после действия
   * внутри (например, отменённый переход в выборе проекта).
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Сфокусировать первый элемент ввода внутри слоя при открытии. */
  initialFocus?: boolean;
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
  open: controlledOpen,
  onOpenChange,
  initialFocus,
}: PopoverProps) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlledOpen ?? innerOpen;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const layerId = useId();

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setInnerOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const close = useCallback(
    (restoreFocus: boolean) => {
      setPos(null);
      if (controlledOpen === undefined) {
        setInnerOpen(false);
      }
      onOpenChange?.(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [controlledOpen, onOpenChange],
  );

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
    if (initialFocus) {
      const first = layerEl.querySelector<HTMLElement>(
        'input:not([disabled]), [role="menuitem"]:not([disabled]), button:not([disabled])',
      );
      first?.focus();
    }
  }, [open, align, initialFocus]);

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
    const onScroll = (event: Event) => {
      // Прокрутка списка внутри поповера его не закрывает.
      const target = event.target;
      if (target instanceof Node && layerRef.current?.contains(target)) {
        return;
      }
      close(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onScroll, true);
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
