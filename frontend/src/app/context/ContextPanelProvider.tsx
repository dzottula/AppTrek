import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/AuthProvider';
import { isEntityRoute, hasEntityKeepOpen } from '../entityRoutes';

export type ContextEntityKind =
  | 'task'
  | 'discussion'
  | 'document'
  | 'colleague'
  | 'skill'
  | 'knowledge'
  | 'vote'
  | 'initiative';

export interface ContextEntity {
  kind: ContextEntityKind;
  id: string;
}

/**
 * Черновик привязан к учётной записи (CR-06): ключ содержит id участника,
 * поэтому после смены аккаунта в той же вкладке чужой текст не читается.
 */
const DRAFT_KEY_PREFIX = 'apptrek.dashaDraft.';

interface ContextPanelValue {
  /** Chat is open (visible now, or hidden alive behind an entity card). */
  chatOpen: boolean;
  chatPinned: boolean;
  entity: ContextEntity | null;
  expanded: boolean;
  chatDraft: string;
  setChatDraft: (value: string) => void;
  /** Attach to the scrollable chat body; survives displacement. */
  chatScrollRef: RefObject<HTMLDivElement>;
  /** Saved scroll offset of the chat body (survives unmount of the element). */
  restoreChatScroll: () => number;
  rememberChatScroll: (top: number) => void;
  /**
   * Раздел, с которого ушли в адресуемую карточку сущности: на него
   * возвращает закрытие карточки (CR-02). Пока URL — маршрут сущности,
   * значение держится неизменным.
   */
  entityBackground: { pathname: string; search: string } | null;
  openChat: () => void;
  closeChat: () => void;
  togglePin: () => void;
  openEntity: (kind: ContextEntityKind, id: string) => void;
  closeEntity: () => void;
  toggleExpand: () => void;
}

const ContextPanelContext = createContext<ContextPanelValue | null>(null);

function readDraft(userId: string | null): string {
  if (!userId) {
    return '';
  }
  try {
    return sessionStorage.getItem(DRAFT_KEY_PREFIX + userId) ?? '';
  } catch {
    return '';
  }
}

export function ContextPanelProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { session } = useAuth();
  const userId = session?.participant.id ?? null;

  const [chatOpen, setChatOpen] = useState(false);
  const [chatPinned, setChatPinned] = useState(false);
  const [entity, setEntity] = useState<ContextEntity | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [chatDraft, setChatDraftState] = useState<string>(() =>
    readDraft(userId),
  );

  // Смена учётной записи (вход после выхода, другой пользователь) переключает
  // черновик на сохранённый текст текущего пользователя (CR-06).
  useEffect(() => {
    setChatDraftState(readDraft(userId));
  }, [userId]);

  // The scroll position of the chat body survives displacement by an entity
  // card: the element unmounts, so the value lives here and is written back
  // into the fresh element by DashaChatPanel.
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef(0);

  const chatOpenRef = useRef(chatOpen);
  chatOpenRef.current = chatOpen;
  const chatPinnedRef = useRef(chatPinned);
  chatPinnedRef.current = chatPinned;
  const entityRef = useRef(entity);
  entityRef.current = entity;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const setChatDraft = useCallback((value: string) => {
    setChatDraftState(value);
    const keyUserId = userIdRef.current;
    if (!keyUserId) {
      return;
    }
    try {
      sessionStorage.setItem(DRAFT_KEY_PREFIX + keyUserId, value);
    } catch {
      // sessionStorage may be unavailable; the in-memory draft still works.
    }
  }, []);

  // Вытеснение панели карточкой черновик не трогает; размонтирование оболочки
  // (выход, смена аккаунта) удаляет сохранённый текст текущего пользователя.
  useEffect(
    () => () => {
      const keyUserId = userIdRef.current;
      if (keyUserId) {
        try {
          sessionStorage.removeItem(DRAFT_KEY_PREFIX + keyUserId);
        } catch {
          // sessionStorage may be unavailable; nothing to clean up.
        }
      }
    },
    [],
  );

  // Один механизм для всех смен URL (CR-01): маршрут сущности сохраняет чат
  // живым (скрытым, если он не закреплён) и не полагается на порядок эффектов
  // загрузки сущности. Уход с маршрута сущности возвращает чат, только если
  // он был открыт до вытеснения. Смена разделов закрывает незакреплённый чат.
  const lastPath = useRef(location.pathname);
  const lastSectionRef = useRef<{ pathname: string; search: string } | null>(
    isEntityRoute(location.pathname)
      ? null
      : { pathname: location.pathname, search: location.search },
  );

  // Вытеснение/закрытие карточки сущности (кнопка «Закрыть», Escape, кнопка
  // «Даша»): панель очищается, а на адресуемом маршруте сущности адрес
  // возвращается к запомненному исходному экрану (CR-02). Без этого клик по
  // ссылке на ту же сущность не меняет pathname и панель не открывается
  // снова, а Back ведёт на мёртвый URL карточки. Замена записи истории
  // (replace) не добавляет лишних шагов; deep link сюда не попадает: после
  // загрузки его адрес уже заменён разделом с флагом keepOpen, и закрытие
  // выполняется без навигации. Навигация и сброс сущности происходят в одном
  // событии (один пакетный рендер), поэтому мигания фона нет.
  const dismissEntity = useCallback(() => {
    const background = isEntityRoute(location.pathname)
      ? lastSectionRef.current
      : null;
    setEntity(null);
    setExpanded(false);
    if (background) {
      navigate(
        { pathname: background.pathname, search: background.search },
        { replace: true },
      );
    }
  }, [location.pathname, navigate]);

  const openChat = useCallback(() => {
    // Вытесненная карточка закрывается тем же механизмом, что и по кнопке
    // «Закрыть»: адрес возвращается к исходному экрану (CR-01/CR-02).
    dismissEntity();
    setChatOpen(true);
  }, [dismissEntity]);

  const closeChat = useCallback(() => {
    setChatOpen(false);
    setExpanded(false);
  }, []);

  const togglePin = useCallback(() => {
    setChatPinned((current) => !current);
  }, []);

  const openEntity = useCallback((kind: ContextEntityKind, id: string) => {
    const body = chatScrollRef.current;
    if (body) {
      savedScroll.current = body.scrollTop;
    }
    setEntity({ kind, id });
    setExpanded(false);
  }, []);

  const closeEntity = dismissEntity;

  const toggleExpand = useCallback(() => {
    setExpanded((current) => !current);
  }, []);

  useEffect(() => {
    // Query-only changes select the settings section behind the detail panel.
    if (!isEntityRoute(location.pathname)) {
      lastSectionRef.current = {pathname: location.pathname, search: location.search};
    }
    if (lastPath.current === location.pathname) {
      return;
    }
    const previousPath = lastPath.current;
    lastPath.current = location.pathname;
    const currentIsEntityPath = isEntityRoute(location.pathname);
    // Карточка сущности (по URL или по флагу deep-link-замены): чат и
    // сущность сохраняются как есть.
    if (currentIsEntityPath || hasEntityKeepOpen(location)) {
      return;
    }
    if (isEntityRoute(previousPath)) {
      // Уход с адресуемой карточки — закрытие сущности навигацией.
      if (entityRef.current) {
        setEntity(null);
        setExpanded(false);
      }
      return;
    }
    if (entityRef.current) {
      setEntity(null);
      setExpanded(false);
    } else if (chatOpenRef.current && !chatPinnedRef.current) {
      setChatOpen(false);
      setExpanded(false);
    }
    // Зависимость только по pathname: state учитывается через hasEntityKeepOpen
    // для текущего location на момент эффекта.
  }, [location.pathname, location.search, location.state]);

  // Escape closes the active panel: expanded state first, then the entity
  // card, then the visible chat. Карточка закрывается тем же dismissEntity,
  // что и по кнопке «Закрыть»: с возвратом адреса к исходному экрану.
  const dismissEntityRef = useRef(dismissEntity);
  dismissEntityRef.current = dismissEntity;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      if (expandedRef.current) {
        setExpanded(false);
        return;
      }
      if (entityRef.current) {
        dismissEntityRef.current();
        return;
      }
      if (chatOpenRef.current) {
        setChatOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const restoreChatScroll = useCallback(() => savedScroll.current, []);
  const rememberChatScroll = useCallback((top: number) => {
    savedScroll.current = top;
  }, []);

  const entityBackground = isEntityRoute(location.pathname)
    ? lastSectionRef.current
    : null;

  const value = useMemo<ContextPanelValue>(
    () => ({
      chatOpen,
      chatPinned,
      entity,
      expanded,
      chatDraft,
      setChatDraft,
      chatScrollRef,
      restoreChatScroll,
      rememberChatScroll,
      entityBackground,
      openChat,
      closeChat,
      togglePin,
      openEntity,
      closeEntity,
      toggleExpand,
    }),
    [
      chatOpen,
      chatPinned,
      entity,
      expanded,
      chatDraft,
      setChatDraft,
      restoreChatScroll,
      rememberChatScroll,
      entityBackground,
      openChat,
      closeChat,
      togglePin,
      openEntity,
      closeEntity,
      toggleExpand,
    ],
  );

  return (
    <ContextPanelContext.Provider value={value}>
      {children}
    </ContextPanelContext.Provider>
  );
}

export function useContextPanel(): ContextPanelValue {
  const context = useContext(ContextPanelContext);
  if (!context) {
    throw new Error('useContextPanel must be used within ContextPanelProvider');
  }
  return context;
}
