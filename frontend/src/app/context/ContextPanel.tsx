import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/ru';
import {
  cx,
  IconCollapse,
  IconClose,
  IconExpand,
  IconPin,
} from '../../shared/ui';
import { Drawer, EmptyState, IconButton } from '../../shared/ds';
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

/** Кнопки чата в шапке панели: закрепить и развернуть/свернуть. */
function ChatToggles() {
  const { t } = useI18n();
  const { togglePin, chatPinned, toggleExpand, expanded } = useContextPanel();

  return (
    <>
      <IconButton
        label={chatPinned ? t('shell.unpinChat') : t('shell.pinChat')}
        aria-pressed={chatPinned}
        onClick={togglePin}
      >
        <IconPin size={16} />
      </IconButton>
      <IconButton
        label={expanded ? t('shell.collapsePanel') : t('shell.expandPanel')}
        onClick={toggleExpand}
      >
        {expanded ? <IconCollapse size={16} /> : <IconExpand size={16} />}
      </IconButton>
    </>
  );
}

/**
 * The single right-side slot. Rendered once by AppShell:
 * - pinned chat  → the docked grid column (ChatDock);
 * - free chat    → the floating non-modal drawer;
 * - entity card  → the floating non-modal drawer (main working area when the
 *   pinned chat stays visible on the right).
 *
 * Обе панели — немодальные: рабочая область остаётся доступной, фокус не
 * запирается; Escape обрабатывает ContextPanelProvider.
 */
export function ChatDock() {
  const { t } = useI18n();
  const { chatOpen, chatPinned, closeChat } = useContextPanel();

  // The docked chat stays visible even while an entity card occupies the
  // main working area (CTX-03) — the entity drawer is laid out to its left.
  if (!chatOpen || !chatPinned) {
    return null;
  }

  return (
    <section
      className="ds-chat-dock"
      aria-label={t('shell.dashaChat')}
      data-testid="chat-dock"
    >
      <div className="ds-panel-head">
        <h2 className="ds-drawer-title">{t('shell.dashaChat')}</h2>
        <div className="ds-drawer-actions">
          <ChatToggles />
          <IconButton label={t('common.close')} onClick={closeChat}>
            <IconClose size={16} />
          </IconButton>
        </div>
      </div>
      <div className="ds-chat-panel">
        <DashaChatPanel />
      </div>
    </section>
  );
}

export function ContextDrawer() {
  const { t } = useI18n();
  const {
    chatOpen,
    chatPinned,
    entity,
    expanded,
    closeChat,
    closeEntity,
    toggleExpand,
  } = useContextPanel();

  if (entity) {
    const dockedChatBehind = chatOpen && chatPinned;
    const closeWithGuard = () => {
      if (
        window.dispatchEvent(
          new Event('apptrek:before-navigate', { cancelable: true }),
        )
      ) {
        closeEntity();
      }
    };
    return (
      <Drawer
        open
        modal={false}
        title={t(ENTITY_LABEL[entity.kind])}
        onClose={closeWithGuard}
        closeLabel={t('common.close')}
        expanded={expanded}
        className={cx(dockedChatBehind && 'ds-drawer--entity-main')}
        actions={
          <IconButton
            label={expanded ? t('shell.collapsePanel') : t('shell.expandPanel')}
            onClick={toggleExpand}
          >
            {expanded ? <IconCollapse size={16} /> : <IconExpand size={16} />}
          </IconButton>
        }
        data-testid="entity-drawer"
        data-entity-kind={entity.kind}
        data-entity-id={entity.id}
      >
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
          <EmptyState title={t('entity.panelNotConnected')} />
        )}
      </Drawer>
    );
  }

  if (chatOpen && !chatPinned) {
    return (
      <Drawer
        open
        modal={false}
        title={t('shell.dashaChat')}
        onClose={closeChat}
        closeLabel={t('common.close')}
        expanded={expanded}
        actions={<ChatToggles />}
        bodyClassName="ds-chat-panel"
        data-testid="chat-drawer"
      >
        <DashaChatPanel />
      </Drawer>
    );
  }

  return null;
}
