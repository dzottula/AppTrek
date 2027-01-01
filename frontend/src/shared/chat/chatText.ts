export type ChatLang = 'ru' | 'en';

export interface ChatStrings {
  placeholder: string;
  send: string;
  copy: string;
  copied: string;
  /** Копирование не удалось: и Clipboard API, и запасной путь недоступны. */
  copyFailed: string;
  details: string;
  fullscreen: string;
  exitFullscreen: string;
  jumpToLatest: string;
  addressee: string;
  addresseePrefix: string;
  loadOlder: string;
  emptyTitle: string;
  today: string;
  yesterday: string;
  unassigned: string;
  assign: string;
  retry: string;
  messageActions: string;
  status: string;
  /** Кнопка микрофона — заглушка: голосовой ввод ещё в разработке. */
  micHint: string;
  /** Канал неактивен (например, проект архивирован): запись недоступна. */
  inactiveChat: string;
}

const STRINGS: Record<ChatLang, ChatStrings> = {
  ru: {
    placeholder: 'Напишите сообщение…',
    send: 'Отправить',
    copy: 'Скопировать ответ',
    copied: 'Скопировано',
    copyFailed: 'Не удалось скопировать',
    details: 'Детали',
    fullscreen: 'На весь экран',
    exitFullscreen: 'Свернуть',
    jumpToLatest: 'К последнему сообщению',
    addressee: 'Кому адресовать сообщение',
    addresseePrefix: 'Кому',
    loadOlder: 'Загрузить предыдущие сообщения',
    emptyTitle: 'Начните разговор',
    today: 'Сегодня',
    yesterday: 'Вчера',
    unassigned: 'не назначен',
    assign: 'Назначить',
    retry: 'Повторить',
    messageActions: 'Действия с сообщением',
    status: 'Статус',
    micHint: 'Голосовой ввод — в разработке',
    inactiveChat: 'Чат недоступен для записи…',
  },
  en: {
    placeholder: 'Write a message…',
    send: 'Send',
    copy: 'Copy message',
    copied: 'Copied',
    copyFailed: 'Could not copy',
    details: 'Details',
    fullscreen: 'Full screen',
    exitFullscreen: 'Exit full screen',
    jumpToLatest: 'Jump to latest',
    addressee: 'Message recipient',
    addresseePrefix: 'To',
    loadOlder: 'Load earlier messages',
    emptyTitle: 'Start the conversation',
    today: 'Today',
    yesterday: 'Yesterday',
    unassigned: 'not assigned',
    assign: 'Assign',
    retry: 'Retry',
    messageActions: 'Message actions',
    status: 'Status',
    micHint: 'Voice input — coming soon',
    inactiveChat: 'Chat is not available for writing…',
  },
};

export function chatStrings(lang: ChatLang): ChatStrings {
  return STRINGS[lang];
}
