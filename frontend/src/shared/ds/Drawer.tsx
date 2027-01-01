import { useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../ui/cx';
import { IconClose } from '../ui/icons';
import { IconButton } from './Button';
import { useModal } from './useModal';

export interface DrawerProps {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
  closeLabel?: string;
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
}: DrawerProps) {
  const panelRef = useModal(open, onClose);
  const titleId = `${useId()}-title`;

  if (!open) {
    return null;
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
      <div
        ref={panelRef}
        className={cx('ds-drawer', className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={width ? { width: `min(${width}px, 100vw)` } : undefined}
      >
        <div className="ds-drawer-head">
          <h2 id={titleId} className="ds-drawer-title">
            {title}
          </h2>
          <IconButton label={closeLabel} size="sm" onClick={onClose}>
            <IconClose size={14} />
          </IconButton>
        </div>
        {children ? <div className="ds-drawer-body">{children}</div> : null}
        {footer ? <div className="ds-drawer-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}
