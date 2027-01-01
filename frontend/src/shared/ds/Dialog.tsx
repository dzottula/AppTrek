import { useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../ui/cx';
import { IconClose } from '../ui/icons';
import { IconButton } from './Button';
import { useModal } from './useModal';

export interface DialogProps {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  closeOnOverlay?: boolean;
  className?: string;
  /** Доступное имя кнопки закрытия. */
  closeLabel?: string;
}

export function Dialog({
  open,
  title,
  description,
  onClose,
  children,
  footer,
  size = 'md',
  closeOnOverlay = true,
  className,
  closeLabel = 'Закрыть',
}: DialogProps) {
  const panelRef = useModal(open, onClose);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descriptionId = description ? `${baseId}-desc` : undefined;

  if (!open) {
    return null;
  }

  return createPortal(
    <div
      className="ds ds-overlay"
      onMouseDown={(event) => {
        if (closeOnOverlay && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        className={cx('ds-dialog', `ds-dialog--${size}`, className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
      >
        <div className="ds-dialog-head">
          <div>
            <h2 id={titleId} className="ds-dialog-title">
              {title}
            </h2>
            {description ? (
              <p id={descriptionId} className="ds-dialog-desc">
                {description}
              </p>
            ) : null}
          </div>
          <IconButton label={closeLabel} size="sm" onClick={onClose}>
            <IconClose size={14} />
          </IconButton>
        </div>
        {children ? <div className="ds-dialog-body">{children}</div> : null}
        {footer ? <div className="ds-dialog-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}
