import {
  useId,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../ui/cx';
import { IconClose } from '../ui/icons';
import { IconButton } from './Button';
import { useModal } from './useModal';

export interface DrawerProps
  extends Omit<HTMLAttributes<HTMLElement>, 'title' | 'onClose' | 'children'> {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
  closeLabel?: string;
  /**
   * Модальная шторка (по умолчанию): затемнение, aria-modal, focus trap,
   * Escape закрывает, фокус возвращается на элемент-источник.
   * `false` — немодальная боковая панель: рабочая область остаётся доступной,
   * фокус не перехватывается и не запирается, затемнения нет. Escape в этом
   * режиме обрабатывает владелец панели.
   */
  modal?: boolean;
  /** Кнопки действий в шапке (перед кнопкой закрытия). */
  actions?: ReactNode;
  /** Не показывать стандартную кнопку закрытия (закрытие уже в actions). */
  hideClose?: boolean;
  /** Развёрнутый вид панели (шире базовой). */
  expanded?: boolean;
  /** Класс контейнера содержимого (например, flex-колонка чата). */
  bodyClassName?: string;
}

export function Drawer({
  open,
  title,
  onClose,
  children,
  footer,
  width,
  className,
  closeLabel = 'Закрыть',
  modal = true,
  actions,
  hideClose = false,
  expanded = false,
  bodyClassName,
  ...rest
}: DrawerProps) {
  const modalRef = useModal(open && modal, onClose);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = `${useId()}-title`;

  if (!open) {
    return null;
  }

  const body = (
    <>
      <div className="ds-drawer-head">
        <h2 id={titleId} className="ds-drawer-title">
          {title}
        </h2>
        {actions || !hideClose ? (
          <div className="ds-drawer-actions">
            {actions}
            {!hideClose ? (
              <IconButton label={closeLabel} size="sm" onClick={onClose}>
                <IconClose size={14} />
              </IconButton>
            ) : null}
          </div>
        ) : null}
      </div>
      {children ? (
        <div className={cx('ds-drawer-body', bodyClassName)}>{children}</div>
      ) : null}
      {footer ? <div className="ds-drawer-foot">{footer}</div> : null}
    </>
  );

  const panelProps = {
    className: cx(
      'ds-drawer',
      modal ? 'ds-drawer--modal' : 'ds-drawer--panel',
      expanded && 'ds-drawer--expanded',
      className,
    ),
    'aria-labelledby': titleId,
    tabIndex: -1,
    style: width ? { width: `min(${width}px, 100vw)` } : undefined,
    ...rest,
  };

  if (!modal) {
    return (
      <aside ref={panelRef} {...panelProps}>
        {body}
      </aside>
    );
  }

  return createPortal(
    <div
      className="ds ds-overlay ds-overlay--drawer"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div ref={modalRef} role="dialog" aria-modal="true" {...panelProps}>
        {body}
      </div>
    </div>,
    document.body,
  );
}
