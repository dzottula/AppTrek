import type { ReactNode } from 'react';
import { Dialog as DsDialog } from '../ds/Dialog';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/**
 * Слой совместимости: диалог дизайн-системы (портал, focus trap, Escape,
 * возврат фокуса инициатору). Прежние actions рендерятся подвалом диалога.
 */
export function Dialog({ open, onClose, title, children, actions, className }: DialogProps) {
  return (
    <DsDialog open={open} onClose={onClose} title={title} footer={actions} className={className}>
      {children}
    </DsDialog>
  );
}

export { ConfirmDialog, type ConfirmDialogProps } from '../ds/ConfirmDialog';
