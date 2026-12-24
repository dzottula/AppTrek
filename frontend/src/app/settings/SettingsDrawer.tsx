import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  ConfirmDialog,
  IconCollapse,
  IconExpand,
  IconButton,
} from '../../shared/ui';
import { useI18n } from '../../i18n';
import { useContextPanel } from '../context/ContextPanelProvider';

interface SettingsDrawerProps {
  /** id of the heading element used as the dialog's accessible name. */
  labelledBy: string;
  title: ReactNode;
  subtitle?: ReactNode;
  statusPill?: ReactNode;
  leftActions?: ReactNode;
  onSave: () => void;
  savePending?: boolean;
  saveDisabled?: boolean;
  dirty: boolean;
  /** Save failure or server error, rendered as role="alert" below the actions. */
  error?: ReactNode | null;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Right sliding editor for the settings section (prototype `.drawer`
 * skeleton). It is a separate `.pm-overlay`/`.pm-drawer` framework so the
 * application's global `.drawer` context panel keeps its own styles.
 * Escape, the overlay and the close button ask for confirmation when the
 * form is dirty; focus moves into the panel on open and returns to the
 * initiator on unmount.
 */
export function SettingsDrawer({
  labelledBy,
  title,
  subtitle,
  statusPill,
  leftActions,
  onSave,
  savePending = false,
  saveDisabled = false,
  dirty,
  error,
  onClose,
  children,
}: SettingsDrawerProps) {
  const { t } = useI18n();
  const { entityBackground } = useContextPanel();
  const covered = Boolean(entityBackground);
  const panelRef = useRef<HTMLElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const stateRef = useRef({ dirty, confirmDiscard, onClose });
  stateRef.current = { dirty, confirmDiscard, onClose };

  useEffect(() => {
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      restoreRef.current?.focus();
      restoreRef.current = null;
    };
  }, []);

  const requestClose = useCallback(() => {
    const current = stateRef.current;
    if (current.dirty && !current.confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    current.onClose();
  }, []);

  useEffect(() => {
    if (covered) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      // A nested ConfirmDialog owns Escape while it is open.
      if (document.querySelector('.modal-overlay')) {
        return;
      }
      event.stopPropagation();
      requestClose();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [requestClose, covered]);

  return (
    <div
      className="pm-overlay"
      style={covered ? { display: 'none' } : undefined}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          requestClose();
        }
      }}
    >
      <section
        ref={panelRef}
        className={expanded ? 'pm-drawer expanded' : 'pm-drawer'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        <header className="pm-drawerhead">
          <div className="pm-drawer-heading">
            <h2 id={labelledBy}>{title}</h2>
            {subtitle}
          </div>
          <div className="pm-drawer-tools">
            {statusPill}
            <IconButton
              label={expanded ? t('shell.collapsePanel') : t('shell.expandPanel')}
              data-testid="pm-drawer-expand"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <IconCollapse size={16} /> : <IconExpand size={16} />}
            </IconButton>
            <button
              type="button"
              className="pm-close"
              aria-label={t('common.close')}
              onClick={requestClose}
              data-testid="pm-drawer-close"
            >
              ×
            </button>
          </div>
        </header>
        <div className="pm-drawerbody">{children}</div>
        <footer className="pm-drawer-actions">
          <div className="pm-drawer-left">{leftActions}</div>
          <div className="pm-drawer-right">
            <Button onClick={requestClose}>{t('gateway.cancel')}</Button>
            <Button
              variant="primary"
              onClick={onSave}
              pending={savePending}
              disabled={saveDisabled}
            >
              {t('gateway.save')}
            </Button>
          </div>
        </footer>
        {error ? (
          <p className="notice pm-drawer-error" role="alert">
            {error}
          </p>
        ) : null}
      </section>
      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
        title={t('models.dirtyTitle')}
        confirmLabel={t('models.dirtyConfirm')}
        cancelLabel={t('common.cancel')}
        danger
      />
    </div>
  );
}
