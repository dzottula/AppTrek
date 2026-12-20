interface ActivitySwitchProps {
  checked: boolean;
  /** Honest pending: the switch is locked while the request is in flight. */
  pending?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  testId?: string;
  onChange: (checked: boolean) => void;
}

/**
 * Real <input type="checkbox"> inside a label, styled as the prototype's
 * activity switch. The checkbox itself is visually hidden but focusable.
 */
export function ActivitySwitch({
  checked,
  pending = false,
  disabled = false,
  ariaLabel,
  title,
  testId,
  onChange,
}: ActivitySwitchProps) {
  return (
    <label className="pm-activity-switch" title={title}>
      <input
        type="checkbox"
        role="switch"
        aria-label={ariaLabel}
        data-testid={testId}
        checked={checked}
        disabled={disabled || pending}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="pm-switch-track" aria-hidden="true" />
    </label>
  );
}
