import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppTrekApiClient } from '../../api/client';
import type { Attachment } from '../../api/types';
import { apiReasonCode } from '../../api/errors';
import { useI18n } from '../../i18n';
import {
  MESSAGE_TEXT_CHARS,
  TEXT_PROMPT_CHARS,
  chatErrorText,
  validateAttachmentFile,
  validationErrorText,
} from './chatAttachments';
import { chatStrings } from './chatText';
import type { ChatAttachmentDraft } from './types';

/** Публичный контракт хука вложений чата (UX-CHAT-02, этап E2). */
export interface ChatAttachmentsController {
  drafts: ChatAttachmentDraft[];
  addFiles: (files: File[]) => void;
  remove: (id: string) => void;
  /** Очистка после успешной отправки: abort + revoke object URL. */
  clear: () => void;
  /** Серверные id готовых вложений, в порядке загрузки. */
  readyIds: string[];
  /** Есть черновик в статусе uploading. */
  uploading: boolean;
  /** Есть черновик в статусе error. */
  failed: boolean;
  /** Есть изображение среди черновиков (любой статус). */
  images: boolean;
  /** Есть готовый текст с textChars > 16000 или сумма textChars > 60000. */
  longText: boolean;
}

/**
 * Общий стейт вложений чата (UX-CHAT-02, этап E2): черновики с локальными id
 * (crypto.randomUUID или счётчик), файл/ответ сервера/AbortController/object
 * URL — в ref-картах. Клиентская валидация без сети, загрузка с повтором,
 * удаление с отменой, очистка и cleanup при размонте. Единый источник логики
 * для всех чатов с вложениями (StrategyChat, ManagementChat).
 */
export function useChatAttachments(options: { projectId: string; client: AppTrekApiClient }): ChatAttachmentsController {
  const { projectId, client } = options;
  const { lang } = useI18n();
  const [drafts, setDrafts] = useState<ChatAttachmentDraft[]>([]);
  const draftsRef = useRef<ChatAttachmentDraft[]>([]);
  const attachmentFiles = useRef(new Map<string, File>());
  const attachmentUploads = useRef(new Map<string, Attachment>());
  const attachmentAbort = useRef(new Map<string, AbortController>());
  const attachmentUrls = useRef(new Map<string, string>());
  const attachmentSeq = useRef(0);

  /** Единая точка записи черновиков: ref-зеркало даёт синхронную валидацию лимитов. */
  const writeDrafts = useCallback((next: ChatAttachmentDraft[]) => {
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  /** Точечная правка одного черновика: ref и состояние меняются согласованно. */
  const patchDraft = useCallback((id: string, patch: (item: ChatAttachmentDraft) => ChatAttachmentDraft) => {
    writeDrafts(draftsRef.current.map((item) => (item.id === id ? patch(item) : item)));
  }, [writeDrafts]);

  /** Загрузка одного черновика; повтор — тот же File с новым запросом. */
  const uploadDraft = useCallback((id: string) => {
    const file = attachmentFiles.current.get(id);
    if (!file) return;
    const controller = new AbortController();
    attachmentAbort.current.set(id, controller);
    client.uploadAttachment(projectId, file, controller.signal)
      .then((attachment) => {
        attachmentUploads.current.set(id, attachment);
        patchDraft(id, (item) => ({
          ...item,
          status: 'ready',
          error: null,
          retry: undefined,
          textChars: attachment.text_chars ?? null,
        }));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const fallback = err instanceof Error ? err.message : String(err);
        const error = chatErrorText(chatStrings(lang), apiReasonCode(err), fallback);
        patchDraft(id, (item) => ({
          ...item,
          status: 'error',
          error,
          retry: () => {
            patchDraft(id, (current) => ({
              ...current,
              status: 'uploading',
              error: null,
              retry: undefined,
            }));
            uploadDraft(id);
          },
        }));
      })
      .finally(() => {
        if (attachmentAbort.current.get(id) === controller) attachmentAbort.current.delete(id);
      });
  }, [client, projectId, lang, patchDraft]);

  /** Приём новых файлов: валидация без сети, изображения получают локальное превью. */
  const addFiles = useCallback((files: File[]) => {
    const strings = chatStrings(lang);
    const next = [...draftsRef.current];
    for (const file of files) {
      const id = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `att-${++attachmentSeq.current}`;
      const problem = validateAttachmentFile(file, next);
      if (problem) {
        next.push({
          id,
          filename: file.name,
          mime: file.type,
          sizeBytes: file.size,
          kind: file.type.startsWith('image/') ? 'image' : 'text',
          status: 'error',
          previewUrl: null,
          error: validationErrorText(strings, problem.code),
          onRemove: () => removeAttachmentRef.current(id),
        });
        continue;
      }
      const isImage = file.type.startsWith('image/');
      const previewUrl = isImage ? URL.createObjectURL(file) : null;
      if (previewUrl) attachmentUrls.current.set(id, previewUrl);
      attachmentFiles.current.set(id, file);
      next.push({
        id,
        filename: file.name,
        mime: file.type,
        sizeBytes: file.size,
        kind: isImage ? 'image' : 'text',
        status: 'uploading',
        previewUrl,
        error: null,
        onRemove: () => removeAttachmentRef.current(id),
      });
      uploadDraft(id);
    }
    writeDrafts(next);
  }, [lang, uploadDraft, writeDrafts]);

  /** Удаление черновика: снимаем загрузку, освобождаем object URL, чистим карты. */
  const remove = useCallback((id: string) => {
    attachmentAbort.current.get(id)?.abort();
    attachmentAbort.current.delete(id);
    const url = attachmentUrls.current.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      attachmentUrls.current.delete(id);
    }
    attachmentFiles.current.delete(id);
    attachmentUploads.current.delete(id);
    writeDrafts(draftsRef.current.filter((item) => item.id !== id));
  }, [writeDrafts]);

  // onRemove в черновиках замыкается на актуальный обработчик без пересоздания
  // самих черновиков при каждом рендере.
  const removeAttachmentRef = useRef(remove);
  useEffect(() => {
    removeAttachmentRef.current = remove;
  }, [remove]);

  /** Очистка черновиков после успешной отправки: abort + revokeObjectURL. */
  const clear = useCallback(() => {
    for (const controller of attachmentAbort.current.values()) controller.abort();
    attachmentAbort.current.clear();
    for (const url of attachmentUrls.current.values()) URL.revokeObjectURL(url);
    attachmentUrls.current.clear();
    attachmentFiles.current.clear();
    attachmentUploads.current.clear();
    writeDrafts([]);
  }, [writeDrafts]);

  // Размонтирование: не оставляем висящих запросов и object URL.
  useEffect(() => () => {
    for (const controller of attachmentAbort.current.values()) controller.abort();
    for (const url of attachmentUrls.current.values()) URL.revokeObjectURL(url);
  }, []);

  const readyIds = drafts
    .filter((item) => item.status === 'ready')
    .map((item) => attachmentUploads.current.get(item.id)?.id)
    .filter((id): id is string => Boolean(id));
  const uploading = drafts.some((item) => item.status === 'uploading');
  const failed = drafts.some((item) => item.status === 'error');
  const images = drafts.some((item) => item.kind === 'image');
  const readyTexts = drafts.filter((item) => item.kind === 'text' && item.status === 'ready');
  const longText = readyTexts.some((item) => (item.textChars ?? 0) > TEXT_PROMPT_CHARS)
    || readyTexts.reduce((sum, item) => sum + (item.textChars ?? 0), 0) > MESSAGE_TEXT_CHARS;

  return { drafts, addFiles, remove, clear, readyIds, uploading, failed, images, longText };
}
