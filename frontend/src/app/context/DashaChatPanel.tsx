import { useEffect } from 'react';
import { useI18n } from '../../i18n';
import { Avatar, Button, EmptyState } from '../../shared/ds';
import { DASHA_PORTRAIT } from '../../shared/ui/portraits';
import { useContextPanel } from './ContextPanelProvider';

/**
 * Содержимое чата Даши: прокручиваемая лента и композер. Шапку панели
 * (заголовок, закрепление, разворачивание, закрытие) рисует оболочка —
 * `ChatDock` или `Drawer` контекстной панели.
 */
export function DashaChatPanel() {
  const { t } = useI18n();
  const {
    chatDraft,
    setChatDraft,
    chatScrollRef,
    restoreChatScroll,
    rememberChatScroll,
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
      <div
        className="chat-scroll"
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
        <EmptyState title={t('shell.chatEmpty')} />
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
