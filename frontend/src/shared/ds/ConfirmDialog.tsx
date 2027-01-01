import type { ReactNode } from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** Разрушительное действие: подтверждение окрашивается в danger. */
  danger?: boolean;
  pending?: boolean;
}

/**
 * Подтверждение необратимого или значимого действия на базе Dialog:
 * focus trap, Escape и возврат фокуса — из диалога; отмена и подтверждение
 * остаются в том же порядке, что и раньше (отмена слева).
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger,
  pending,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={pending}>
            {cancelLabel}
          </Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            onClick={onConfirm}
            pending={pending}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {description ? <p className="ds-dialog-text">{description}</p> : null}
    </Dialog>
  );
}
