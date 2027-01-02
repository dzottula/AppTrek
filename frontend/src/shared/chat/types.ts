import type { ReactNode } from 'react';

/** Кто автор сообщения: человек (владелец/участник), ИИ-коллега или система. */
export type ChatAuthorKind = 'human' | 'colleague' | 'system';

export interface ChatAuthor {
  id: string;
  name: string;
  /** Роль/подпись под именем: «Менеджер проекта», «Технический советник»… */
  role?: string;
  /** Стабильный локальный путь портрета `/portraits/pNN.webp`; нет — монограмма. */
  portrait?: string;
  kind: ChatAuthorKind;
}

/** Пара «подпись — значение» для раскрываемых технических сведений. */
export interface ChatDetail {
  label: string;
  value: string;
}

export interface ChatMessageItem {
  id: string;
  /** Отсутствует только у системных сообщений. */
  author?: ChatAuthor;
  body: string;
  /** ISO-время; без него сообщение попадает в текущий день. */
  createdAt?: string | null;
  /** Сообщение текущего пользователя: справа, облачко, без имени и аватара. */
  mine?: boolean;
  /** Системная заметка: центрированная плашка, без автора и действий. */
  system?: boolean;
  /** Технические сведения сообщения — скрыты под «Детали». */
  details?: ChatDetail[];
  /** Вложения отправленного сообщения: миниатюры/чипы-ссылки под текстом. */
  attachments?: ChatSentAttachment[];
}

/** Статус черновика вложения в композере. */
export type ChatAttachmentStatus = 'uploading' | 'ready' | 'error';

export interface ChatAttachmentDraft {
  id: string;                 // локальный ключ строки
  filename: string;
  mime: string;
  sizeBytes: number;
  kind: 'image' | 'text';
  status: ChatAttachmentStatus;
  /** object URL локального превью (изображение) либо готовый URL содержимого. */
  previewUrl?: string | null;
  /** Человеческий текст ошибки загрузки/валидации. */
  error?: string | null;
  /** Символов текста в готовом текстовом файле (сервер); у изображений null. */
  textChars?: number | null;
  retry?: () => void;
  onRemove: () => void;
}

/** Вложение уже отправленного сообщения (лента). */
export interface ChatSentAttachment {
  id: string; filename: string; mime: string; kind: 'image' | 'text'; sizeBytes: number;
  /** Символов текста в текстовом вложении; у изображений null. */
  textChars?: number | null;
  url: string;
}

export interface ChatAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface ChatParticipant {
  id: string;
  name: string;
  role: string;
  portrait?: string;
  available?: boolean;
  /** Участник не назначен: пунктирная плашка с действием назначения. */
  missing?: boolean;
  reason?: string | null;
  assign?: ChatAction;
}

export interface ChatAddressee {
  id: string;
  label: string;
  hint?: string;
  portrait?: string;
  available: boolean;
  reason?: string | null;
}

export type ChatActionIcon = 'stop' | 'resume';

export interface ChatActivityItem {
  id: string;
  author?: ChatAuthor;
  /** «Технический советник · Готовит ответ» */
  label: string;
  reason?: string | null;
  tone?: 'progress' | 'blocked';
  /** Показывать анимированные точки. */
  busy?: boolean;
  actions?: Array<ChatAction & { id: string; icon?: ChatActionIcon; pending?: boolean }>;
}

export interface ChatMessageAction {
  id: string;
  label: string;
  icon?: ReactNode;
  onSelect: (message: ChatMessageItem) => void;
}

/**
 * Дополнительное действие отправки в композере (кнопка-подпись слева в нижней
 * панели, рядом с выбором адресата). Клик не отправляет форму; основное
 * действие остаётся `onSend` (кнопка отправки + Enter).
 */
export interface ChatComposerAction {
  id: string;
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  pending?: boolean;
}

export interface ChatComposerState {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  canSend: boolean;
  disabled?: boolean;
  pending?: boolean;
  /** Доступное имя поля ввода. */
  label?: string;
  placeholder?: string;
  sendLabel?: string;
  maxLength?: number;
  /** Дополнительные действия отправки (например «Сохранить заметку»). */
  secondaryActions?: ChatComposerAction[];
  /** Черновики вложений над полем ввода; пусто/undefined — строка не рисуется. */
  attachments?: ChatAttachmentDraft[];
  /**
   * Приём новых файлов («+», drop, paste). Если не передан — функции вложений
   * в чате недоступны: кнопки «+» нет, drop/paste не перехватываются.
   */
  onFiles?: (files: File[]) => void;
}

export interface ChatModel {
  /** Заголовок чата; в полноэкранном режиме показывается всегда. */
  title?: string;
  participants: ChatParticipant[];
  /** Действие шапки «Команда проекта» и т. п. */
  participantsAction?: { label: string; onClick: () => void };
  messages: ChatMessageItem[];
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  addressees?: ChatAddressee[];
  addresseeId?: string;
  onAddresseeChange?: (id: string) => void;
  activity?: ChatActivityItem[];
  notices?: Array<{ id: string; text: string; tone?: 'info' | 'warn' }>;
  /** Технические сведения последнего ответа — под «Детали» у поля ввода. */
  technical?: ChatDetail[];
  error?: string | null;
  loadError?: boolean;
  onRetry?: () => void;
  empty?: { title?: string; description: string };
  composer?: ChatComposerState;
  /** Если ввод недоступен (не владелец, архив) — одна строка под лентой. */
  footerNotice?: string;
  messageActions?: ChatMessageAction[];
}

export type ChatMode = 'full' | 'compact';

export interface AppTrekChatProps {
  model: ChatModel;
  mode?: ChatMode;
  /** Показывать title в шапке; в полноэкранном режиме title виден всегда. */
  showTitle?: boolean;
  /** Управляемый полноэкранный режим; без пропа — внутреннее состояние. */
  fullscreen?: boolean;
  onFullscreenChange?: (value: boolean) => void;
  className?: string;
  /** data-testid корня (например `strategy-chat`). */
  testId?: string;
  ariaLabel?: string;
  /** Доступное имя кнопки разворачивания (для тестов/локализации). */
  fullscreenLabel?: string;
  exitFullscreenLabel?: string;
}
