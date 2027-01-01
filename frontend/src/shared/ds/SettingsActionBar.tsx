import type { ReactNode } from 'react';
import { Button } from './Button';

export interface SettingsActionBarProps {
  /** Контекстные действия слева в той же строке. */
  children?: ReactNode;
  onCancel: () => void;
  cancelLabel: string;
  /** Разделы без редактируемых полей держат кнопку видимой, но неактивной. */
  cancelDisabled?: boolean;
  onSave: () => void;
  saveLabel: string;
  savePending?: boolean;
  saveDisabled?: boolean;
}

/**
 * Липкая панель действий настроек под верхней строкой: «Отмена» и
 * «Сохранить» всегда справа, контекстные действия — слева, перенос на узких
 * экранах управляемый.
 */
export function SettingsActionBar({
  children,
  onCancel,
  cancelLabel,
  cancelDisabled,
  onSave,
  saveLabel,
  savePending,
  saveDisabled,
}: SettingsActionBarProps) {
  return (
    <div className="ds-setting-actions">
      {children}
      <span className="ds-setting-actions-spacer" />
      <Button onClick={onCancel} disabled={cancelDisabled}>
        {cancelLabel}
      </Button>
      <Button variant="primary" onClick={onSave} pending={savePending} disabled={saveDisabled}>
        {saveLabel}
      </Button>
    </div>
  );
}
