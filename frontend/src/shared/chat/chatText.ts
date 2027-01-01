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
  /** Кнопка «+» — выбор файлов вложений. */
  attach: string;
  /** Подсказка у строки вложений о допустимых файлах. */
  attachHint: string;
  /** Оверлей перетаскивания файлов на чат. */
  dropHint: string;
  /** Кнопка удаления черновика вложения. */
  removeAttachment: string;
  /** Кнопка повтора неудавшейся загрузки. */
  retryUpload: string;
  /** Статус черновика, пока файл загружается. */
  uploading: string;
  /** Доступное имя строки вложений в композере. */
  attachmentsLabel: string;
  /** Ссылка на изображение-вложение в ленте. */
  openAttachment: string;
  /** Ссылка на документ-вложение в ленте. */
  downloadAttachment: string;
  /** Ошибка валидации: файл больше лимита. */
  fileTooLarge: string;
  /** Ошибка валидации: тип файла не поддерживается. */
  unsupportedType: string;
  /** Ошибка валидации: вложений больше лимита. */
  attachmentLimit: string;
  /** Ошибка отправки: модель адресата не принимает изображения. */
  visionUnsupported: string;
  /** Ошибка загрузки без более конкретной причины. */
  uploadFailed: string;
  /** Описание пустого управленческого чата (этап B: не дублировать заголовок). */
  emptyDescription: string;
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
    attach: 'Прикрепить файлы',
    attachHint: 'Изображения png/jpeg/webp до 5 МБ, текстовые файлы до 1 МБ, не более 10 на сообщение',
    dropHint: 'Отпустите файлы, чтобы прикрепить',
    removeAttachment: 'Удалить вложение',
    retryUpload: 'Повторить загрузку',
    uploading: 'Загрузка…',
    attachmentsLabel: 'Вложения',
    openAttachment: 'Открыть вложение',
    downloadAttachment: 'Скачать вложение',
    fileTooLarge: 'Файл слишком большой',
    unsupportedType: 'Неподдерживаемый формат файла',
    attachmentLimit: 'Слишком много вложений',
    visionUnsupported: 'Модель адресата не поддерживает изображения',
    uploadFailed: 'Не удалось загрузить файл',
    emptyDescription: 'Напишите первое сообщение менеджеру проекта или техническому советнику.',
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
    attach: 'Attach files',
    attachHint: 'Images png/jpeg/webp up to 5 MB, text files up to 1 MB, at most 10 per message',
    dropHint: 'Drop files to attach',
    removeAttachment: 'Remove attachment',
    retryUpload: 'Retry upload',
    uploading: 'Uploading…',
    attachmentsLabel: 'Attachments',
    openAttachment: 'Open attachment',
    downloadAttachment: 'Download attachment',
    fileTooLarge: 'File is too large',
    unsupportedType: 'Unsupported file type',
    attachmentLimit: 'Too many attachments',
    visionUnsupported: 'The recipient model does not support images',
    uploadFailed: 'Could not upload the file',
    emptyDescription: 'Write the first message to the project manager or technical advisor.',
  },
};

export function chatStrings(lang: ChatLang): ChatStrings {
  return STRINGS[lang];
}
