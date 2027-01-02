import { describe, expect, it } from 'vitest';
import { chatErrorText as chatErrorTextViaStrategyModel } from '../../components/strategyChatModel';
import { chatStrings } from './chatText';
import {
  IMAGE_MIMES,
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_TEXT_BYTES,
  TEXT_EXTENSIONS,
  TEXT_PROMPT_CHARS,
  MESSAGE_TEXT_CHARS,
  chatErrorText,
  sentChatAttachments,
  validateAttachmentFile,
  type ChatAttachmentSummary,
} from './chatAttachments';

const s = chatStrings('ru');

const fileOf = (name: string, type: string, size: number): File =>
  new File([new Uint8Array(size)], name, { type });

const summary = (overrides: Partial<ChatAttachmentSummary> = {}): ChatAttachmentSummary => ({
  kind: 'text',
  status: 'ready',
  sizeBytes: 0,
  ...overrides,
});

describe('chatAttachments (shared/chat, этап E2)', () => {
  it('константы повторяют серверные лимиты', () => {
    expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_TEXT_BYTES).toBe(1024 * 1024);
    expect(MAX_IMAGE_TOTAL_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_ATTACHMENTS).toBe(10);
    expect(TEXT_PROMPT_CHARS).toBe(16000);
    expect(MESSAGE_TEXT_CHARS).toBe(60000);
    expect([...IMAGE_MIMES].sort()).toEqual(['image/jpeg', 'image/png', 'image/webp']);
    expect([...TEXT_EXTENSIONS].sort()).toEqual(['.csv', '.json', '.md', '.txt']);
  });

  describe('validateAttachmentFile', () => {
    it('поддержанные изображения и тексты проходят без сети', () => {
      expect(validateAttachmentFile(fileOf('a.png', 'image/png', 100), [])).toBeNull();
      expect(validateAttachmentFile(fileOf('a.jpg', 'image/jpeg', 100), [])).toBeNull();
      expect(validateAttachmentFile(fileOf('a.webp', 'image/webp', 100), [])).toBeNull();
      expect(validateAttachmentFile(fileOf('a.txt', 'text/plain', 100), [])).toBeNull();
      // Тип по расширению: файлы без mime тоже принимаются по расширению.
      expect(validateAttachmentFile(fileOf('a.md', '', 100), [])).toBeNull();
      expect(validateAttachmentFile(fileOf('a.csv', '', 100), [])).toBeNull();
      expect(validateAttachmentFile(fileOf('a.json', '', 100), [])).toBeNull();
    });

    it('неподдержанные типы — unsupported_type (и по mime, и по расширению)', () => {
      expect(validateAttachmentFile(fileOf('virus.exe', 'application/x-msdownload', 10), []))
        .toEqual({ code: 'unsupported_type' });
      expect(validateAttachmentFile(fileOf('clip.gif', 'image/gif', 10), []))
        .toEqual({ code: 'unsupported_type' });
    });

    it('изображение больше 5 МиБ — too_large', () => {
      const big = fileOf('big.png', 'image/png', MAX_IMAGE_BYTES + 1);
      expect(validateAttachmentFile(big, [])).toEqual({ code: 'too_large' });
      expect(validateAttachmentFile(fileOf('ok.png', 'image/png', MAX_IMAGE_BYTES), [])).toBeNull();
    });

    it('текст больше 1 МиБ — too_large', () => {
      expect(validateAttachmentFile(fileOf('big.txt', 'text/plain', MAX_TEXT_BYTES + 1), []))
        .toEqual({ code: 'too_large' });
      expect(validateAttachmentFile(fileOf('ok.md', 'text/markdown', MAX_TEXT_BYTES), [])).toBeNull();
    });

    it('суммарный объём изображений считается по принятым черновикам (ошибки не считаются)', () => {
      const five = fileOf('five.png', 'image/png', 5 * 1024 * 1024);
      const four = fileOf('four.png', 'image/png', 4 * 1024 * 1024);
      const accepted = [
        summary({ kind: 'image', status: 'ready', sizeBytes: 6 * 1024 * 1024 }),
      ];
      // 6 + 4 = 10 МиБ ровно — проходит.
      expect(validateAttachmentFile(four, accepted)).toBeNull();
      // 6 + 5 = 11 МиБ — превышение.
      expect(validateAttachmentFile(five, accepted)).toEqual({ code: 'too_large' });
      // Ошибочный черновик не считается в сумме: 10 МиБ лимит не задет.
      const withError = [summary({ kind: 'image', status: 'error', sizeBytes: 6 * 1024 * 1024 })];
      expect(validateAttachmentFile(five, withError)).toBeNull();
    });

    it('лимит 10 вложений на сообщение — limit', () => {
      const existing = Array.from({ length: MAX_ATTACHMENTS }, () => summary({ sizeBytes: 1 }));
      expect(existing).toHaveLength(MAX_ATTACHMENTS);
      expect(validateAttachmentFile(fileOf('a.txt', 'text/plain', 1), existing))
        .toEqual({ code: 'limit' });
      // Девятое вложение ещё проходит.
      expect(validateAttachmentFile(fileOf('a.txt', 'text/plain', 1), existing.slice(1))).toBeNull();
    });
  });

  describe('chatErrorText', () => {
    it('маппинг кодов вложений на человеческие тексты', () => {
      expect(chatErrorText(s, 'attachment_unsupported_type', 'x')).toBe(s.unsupportedType);
      expect(chatErrorText(s, 'attachment_too_large', 'x')).toBe(s.fileTooLarge);
      expect(chatErrorText(s, 'attachment_limit', 'x')).toBe(s.attachmentLimit);
      expect(chatErrorText(s, 'attachment_invalid', 'x')).toBe(s.uploadFailed);
      expect(chatErrorText(s, 'attachment_conflict', 'x')).toBe(s.uploadFailed);
      expect(chatErrorText(s, 'upload_failed', 'x')).toBe(s.uploadFailed);
      expect(chatErrorText(s, 'vision_unsupported', 'x')).toBe(s.visionUnsupported);
    });

    it('неизвестный код и null — запасной текст', () => {
      expect(chatErrorText(s, null, 'запасной')).toBe('запасной');
      expect(chatErrorText(s, 'http_500', 'запасной')).toBe('запасной');
      expect(chatErrorText(s, 'unknown_reason', 'detail')).toBe('detail');
    });

    it('реэкспорт из strategyChatModel остаётся рабочим (импорт этапа D не сломан)', () => {
      expect(chatErrorTextViaStrategyModel).toBe(chatErrorText);
      expect(chatErrorTextViaStrategyModel(s, 'attachment_limit', 'x')).toBe(s.attachmentLimit);
    });
  });

  describe('sentChatAttachments', () => {
    it('маппинг Attachment → ChatSentAttachment с URL содержимого и textChars', () => {
      const result = sentChatAttachments([
        {
          id: 'att-9', filename: 'schema.png', mime: 'image/png', kind: 'image',
          size_bytes: 2048, sha256: 'a'.repeat(64),
        },
        {
          id: 'att-10', filename: 'report.md', mime: 'text/markdown', kind: 'text',
          size_bytes: 4096, sha256: 'b'.repeat(64), text_chars: 1234,
        },
      ]);
      expect(result).toEqual([
        {
          id: 'att-9', filename: 'schema.png', mime: 'image/png', kind: 'image',
          sizeBytes: 2048, textChars: null, url: '/api/v1/attachments/att-9/content',
        },
        {
          id: 'att-10', filename: 'report.md', mime: 'text/markdown', kind: 'text',
          sizeBytes: 4096, textChars: 1234, url: '/api/v1/attachments/att-10/content',
        },
      ]);
    });

    it('без вложений или с пустым списком — undefined', () => {
      expect(sentChatAttachments(undefined)).toBeUndefined();
      expect(sentChatAttachments([])).toBeUndefined();
    });
  });
});
