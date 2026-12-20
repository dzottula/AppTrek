import type { ReactNode } from 'react';
import { Button } from './Button';

export interface SettingsActionBarProps {
  /** Context actions rendered on the left side of the same row. */
  children?: ReactNode;
  onCancel: () => void;
  cancelLabel: string;
  /** Sections without editable fields keep the button visible but inert. */
  cancelDisabled?: boolean;
  onSave: () => void;
  saveLabel: string;
  savePending?: boolean;
  saveDisabled?: boolean;
}

/**
 * Sticky action bar pinned under the top bar: "Cancel" and "Save changes"
 * stay on the right in a stable position, contextual actions sit on the left
 * of the same row and wrap in a controlled way on narrow screens.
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
    <div className="setting-actions">
      {children}
      <span className="spacer" />
      <Button onClick={onCancel} disabled={cancelDisabled}>{cancelLabel}</Button>
      <Button variant="primary" onClick={onSave} pending={savePending} disabled={saveDisabled}>
        {saveLabel}
      </Button>
    </div>
  );
}
