import { useEffect } from 'react';
import { useI18n } from '../../i18n';
import { Avatar, Button, EmptyState, IconButton } from '../../shared/ui';
import { DASHA_PORTRAIT } from '../../shared/ui/portraits';
import {
  IconClose,
  IconCollapse,
  IconExpand,
  IconPin,
} from '../../shared/ui';
import { useContextPanel } from './ContextPanelProvider';

export function DashaChatPanel() {
  const { t } = useI18n();
  const {
    chatDraft,
    setChatDraft,
    chatScrollRef,
    restoreChatScroll,
    rememberChatScroll,
    closeChat,
    togglePin,
    chatPinned,
    toggleExpand,
    expanded,
  } = useContextPanel();

  // Restore the scroll position saved before the chat was displaced by an
  // entity card (or closed): the element remounts, the position must not reset.
  useEffect(() => {
    const body = chatScrollRef.current;
    if (body) {
      body.scrollTop = restoreChatScroll();
    }
    // Runs only on mount of a fresh chat body.
  }, []);

  return (
    <>
      <div className="drawerhead">
        <b>{t('shell.dashaChat')}</b>
        <div className="actions">
          <IconButton
            className={chatPinned ? 'chat-pin active' : 'chat-pin'}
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
          <IconButton label={t('common.close')} onClick={closeChat}>
            <IconClose size={16} />
          </IconButton>
        </div>
      </div>
      <div
        className="drawerbody chat-scroll"
        ref={chatScrollRef}
        onScroll={(event) => rememberChatScroll(event.currentTarget.scrollTop)}
      >
        <div className="row">
          <Avatar name={t('shell.dasha')} size={76} portrait={DASHA_PORTRAIT} />
          <div>
            <h2>{t('shell.dasha')}</h2>
            <small>{t('shell.dashaChat')}</small>
          </div>
        </div>
        <EmptyState description={t('shell.chatEmpty')} />
      </div>
      <div className="chat-compose">
        <textarea
          value={chatDraft}
          onChange={(event) => setChatDraft(event.target.value)}
          placeholder={t('shell.chatPlaceholder')}
          aria-label={t('shell.chatPlaceholder')}
        />
        <div className="row between wrap">
          <Button variant="primary" disabled title={t('shell.chatSendDisabled')}>
            {t('discussions.send')}
          </Button>
          <small className="muted">{t('shell.chatSendDisabled')}</small>
        </div>
      </div>
    </>
  );
}
