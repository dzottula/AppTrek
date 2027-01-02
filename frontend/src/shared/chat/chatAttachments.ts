import type { Attachment } from '../../api/types';
import type { ChatStrings } from './chatText';
import type { ChatSentAttachment } from './types';

/* Лимиты вложений (UX-CHAT-02) — зеркальное отражение серверных:
   изображения png/jpeg/webp ≤ 5 МиБ (суммарно ≤ 10 МиБ на сообщение),
   текст txt/md/csv/json ≤ 1 МиБ, не более 10 вложений на сообщение;
   в промпт модели идёт не более 16 000 символов каждого текста
   и 60 000 символов на сообщение. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
export const MAX_IMAGE_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const TEXT_PROMPT_CHARS = 16000;
export const MESSAGE_TEXT_CHARS = 60000;

export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json']);

/** Код причины отказа валидации файла на клиенте (без сети). */
export type ChatAttachmentValidationCode = 'unsupported_type' | 'too_large' | 'limit';

/** Минимальный набор сведений о принятых черновиках для валидации лимитов. */
export interface ChatAttachmentSummary {
  kind: 'image' | 'text';
  status: 'uploading' | 'ready' | 'error';
  sizeBytes: number;
}

/**
 * Предварительная валидация файла на клиенте: неподходящие сразу получают
 * код отказа, без сетевого запроса. Суммарный объём изображений считается
 * по уже принятым черновикам сообщения; сверх лимита количества — код `limit`.
 */
export function validateAttachmentFile(
  file: File,
  existing: ReadonlyArray<ChatAttachmentSummary>,
): { code: ChatAttachmentValidationCode } | null {
  if (existing.length >= MAX_ATTACHMENTS) {
    return { code: 'limit' };
  }
  const dot = file.name.lastIndexOf('.');
  const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (file.type.startsWith('image/')) {
    if (!IMAGE_MIMES.has(file.type)) {
      return { code: 'unsupported_type' };
    }
    const imageTotal = existing
      .filter((item) => item.kind === 'image' && item.status !== 'error')
      .reduce((sum, item) => sum + item.sizeBytes, 0);
    if (file.size > MAX_IMAGE_BYTES || imageTotal + file.size > MAX_IMAGE_TOTAL_BYTES) {
      return { code: 'too_large' };
    }
    return null;
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (file.size > MAX_TEXT_BYTES) {
      return { code: 'too_large' };
    }
    return null;
  }
  return { code: 'unsupported_type' };
}

/** Человеческий текст отказа валидации — те же строки, что и у ошибок загрузки. */
export function validationErrorText(s: ChatStrings, code: ChatAttachmentValidationCode): string {
  switch (code) {
    case 'unsupported_type':
      return s.unsupportedType;
    case 'too_large':
      return s.fileTooLarge;
    case 'limit':
      return s.attachmentLimit;
  }
}

/**
 * Человеческий текст ошибки вложений по коду причины сервера (этап D);
 * неизвестный код — запасной текст (detail). Чистая функция без React.
 */
export function chatErrorText(s: ChatStrings, code: string | null, fallback: string): string {
  switch (code) {
    case 'attachment_unsupported_type':
      return s.unsupportedType;
    case 'attachment_too_large':
      return s.fileTooLarge;
    case 'attachment_limit':
      return s.attachmentLimit;
    case 'attachment_invalid':
    case 'attachment_conflict':
    case 'upload_failed':
      return s.uploadFailed;
    case 'vision_unsupported':
      return s.visionUnsupported;
    default:
      return fallback;
  }
}

/** Вложения истории канала → вложения сообщения чата; без вложений — undefined. */
export function sentChatAttachments(
  attachments?: Attachment[],
): ChatSentAttachment[] | undefined {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }
  return attachments.map(
    (attachment: Attachment): ChatSentAttachment => ({
      id: attachment.id,
      filename: attachment.filename,
      mime: attachment.mime,
      kind: attachment.kind,
      sizeBytes: attachment.size_bytes,
      textChars: attachment.text_chars ?? null,
      url: `/api/v1/attachments/${attachment.id}/content`,
    }),
  );
}
