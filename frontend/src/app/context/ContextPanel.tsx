import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/ru';
import {
  EmptyState,
  IconButton,
  cx,
  IconClose,
  IconCollapse,
  IconExpand,
} from '../../shared/ui';
import { useContextPanel, type ContextEntityKind } from './ContextPanelProvider';
import { ColleaguePanel } from './entities/ColleaguePanel';
import { DashaChatPanel } from './DashaChatPanel';
import { DiscussionPanel } from './entities/DiscussionPanel';
import { DocumentPanel } from './entities/DocumentPanel';
import { TaskPanel } from './entities/TaskPanel';

const ENTITY_LABEL: Record<ContextEntityKind, TranslationKey> = {
  task: 'entity.task',
  discussion: 'entity.discussion',
  document: 'entity.document',
  colleague: 'entity.colleague',
  skill: 'entity.skill',
  knowledge: 'entity.knowledge',
  vote: 'entity.vote',
  initiative: 'entity.initiative',
};

/**
 * The single right-side slot. Rendered once by AppShell:
 * - pinned chat  → the docked grid column (ChatDock);
 * - free chat    → the floating drawer;
 * - entity card  → the floating drawer (main working area when the pinned
 *   chat stays visible on the right).
 */
export function ChatDock() {
  const { t } = useI18n();
  const { chatOpen, chatPinned } = useContextPanel();

  // The docked chat stays visible even while an entity card occupies the
  // main working area (CTX-03) — the entity drawer is laid out to its left.
  if (!chatOpen || !chatPinned) {
    return null;
  }

  return (
    <section
      className="chat-dock"
      aria-label={t('shell.dashaChat')}
      data-testid="chat-dock"
    >
      <DashaChatPanel />
    </section>
  );
}

export function ContextDrawer() {
  const { t } = useI18n();
  const { chatOpen, chatPinned, entity, expanded, closeEntity, toggleExpand } =
    useContextPanel();

  if (entity) {
    const dockedChatBehind = chatOpen && chatPinned;
    return (
      <section
        className={cx(
          'drawer',
          dockedChatBehind && 'entity-main',
          expanded && 'full',
        )}
        aria-label={t(ENTITY_LABEL[entity.kind])}
        data-testid="entity-drawer"
        data-entity-kind={entity.kind}
        data-entity-id={entity.id}
      >
        <div className="drawerhead">
          <span className="grow">
            <b>{t(ENTITY_LABEL[entity.kind])}</b>
          </span>
          <div className="actions">
            <IconButton
              label={expanded ? t('shell.collapsePanel') : t('shell.expandPanel')}
              onClick={toggleExpand}
            >
              {expanded ? <IconCollapse size={16} /> : <IconExpand size={16} />}
            </IconButton>
            <IconButton label={t('common.close')} onClick={() => {
              if (window.dispatchEvent(new Event('apptrek:before-navigate', { cancelable: true }))) closeEntity();
            }}>
              <IconClose size={16} />
            </IconButton>
          </div>
        </div>
        <div className="drawerbody">
          {/* Ключ по kind и id: при смене сущности панель пересоздаётся с
              чистым состоянием, а не показывает данные прошлой сущности
              до прихода новых (CR-03). */}
          {entity.kind === 'task' ? (
            <TaskPanel key={`task:${entity.id}`} taskId={entity.id} />
          ) : entity.kind === 'discussion' ? (
            <DiscussionPanel key={`discussion:${entity.id}`} discussionId={entity.id} />
          ) : entity.kind === 'document' ? (
            <DocumentPanel key={`document:${entity.id}`} documentId={entity.id} />
          ) : entity.kind === 'colleague' ? (
            <ColleaguePanel key={`colleague:${entity.id}`} colleagueId={entity.id} />
          ) : (
            <EmptyState description={t('entity.panelNotConnected')} />
          )}
        </div>
      </section>
    );
  }

  if (chatOpen && !chatPinned) {
    return (
      <section
        className={cx('drawer', expanded && 'full')}
        aria-label={t('shell.dashaChat')}
        data-testid="chat-drawer"
      >
        <DashaChatPanel />
      </section>
    );
  }

  return null;
}
