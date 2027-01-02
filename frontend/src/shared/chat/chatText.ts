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
  /** Подсказка у кнопки «+» и строки вложений о допустимых файлах (п.6). */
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
  /** Ошибка валидации: файл больше лимита (п.6). */
  fileTooLarge: string;
  /** Ошибка валидации: тип файла не поддерживается (п.6). */
  unsupportedType: string;
  /** Ошибка валидации: вложений больше лимита (п.6). */
  attachmentLimit: string;
  /** Подсказка: текст файла длиннее лимита промпта (п.6). */
  longTextHint: string;
  /** Подсказка: изображения видит модель только в текущем сообщении (п.6). */
  imagesCurrentOnlyHint: string;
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
    attachHint: 'Прикрепить файлы: PNG, JPEG, WebP до 5 МиБ; TXT, MD, CSV, JSON до 1 МиБ',
    dropHint: 'Отпустите файлы, чтобы прикрепить: PNG, JPEG, WebP, TXT, MD, CSV, JSON',
    removeAttachment: 'Удалить вложение',
    retryUpload: 'Повторить загрузку',
    uploading: 'Загрузка…',
    attachmentsLabel: 'Вложения',
    openAttachment: 'Открыть вложение',
    downloadAttachment: 'Скачать вложение',
    fileTooLarge: 'Файл слишком большой: изображение — до 5 МиБ, текст — до 1 МиБ',
    unsupportedType: 'Неподдерживаемый формат. Допустимы: PNG, JPEG, WebP, TXT, MD, CSV, JSON',
    attachmentLimit: 'Не больше 10 вложений к одному сообщению',
    longTextHint: 'Длинный текст: модель получит только первые 16 000 символов файла (всего до 60 000 символов на сообщение)',
    imagesCurrentOnlyHint: 'Изображения передаются модели только в этом сообщении — в следующих репликах она их уже не увидит',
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
    attachHint: 'Attach files: PNG, JPEG, WebP up to 5 MiB; TXT, MD, CSV, JSON up to 1 MiB',
    dropHint: 'Drop files to attach: PNG, JPEG, WebP, TXT, MD, CSV, JSON',
    removeAttachment: 'Remove attachment',
    retryUpload: 'Retry upload',
    uploading: 'Uploading…',
    attachmentsLabel: 'Attachments',
    openAttachment: 'Open attachment',
    downloadAttachment: 'Download attachment',
    fileTooLarge: 'File is too large: images up to 5 MiB, text up to 1 MiB',
    unsupportedType: 'Unsupported format. Allowed: PNG, JPEG, WebP, TXT, MD, CSV, JSON',
    attachmentLimit: 'No more than 10 attachments per message',
    longTextHint: 'Long text: the model will receive only the first 16,000 characters of the file (up to 60,000 characters per message in total)',
    imagesCurrentOnlyHint: 'Images are passed to the model only in this message — it will not see them in later replies',
    visionUnsupported: 'The recipient model does not support images',
    uploadFailed: 'Could not upload the file',
    emptyDescription: 'Write the first message to the project manager or technical advisor.',
  },
};

export function chatStrings(lang: ChatLang): ChatStrings {
  return STRINGS[lang];
}
