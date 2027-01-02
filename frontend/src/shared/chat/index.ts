export { AppTrekChat, shouldSendOnKeyDown } from './AppTrekChat';
export type {
  AppTrekChatProps,
  ChatAction,
  ChatActionIcon,
  ChatActivityItem,
  ChatAddressee,
  ChatAttachmentDraft,
  ChatAttachmentStatus,
  ChatAuthor,
  ChatAuthorKind,
  ChatComposerState,
  ChatDetail,
  ChatMessageAction,
  ChatMessageItem,
  ChatMode,
  ChatModel,
  ChatParticipant,
  ChatSentAttachment,
} from './types';
export { chatStrings, type ChatLang, type ChatStrings } from './chatText';
export {
  parseChatMarkdown,
  parseInline,
  formatChatDay,
  formatChatTime,
  type ChatBlock,
  type ChatInline,
  type ChatTableBlock,
} from './markdown';
export { ChatMarkdown } from './ChatMarkdown';
export {
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_TEXT_BYTES,
  MESSAGE_TEXT_CHARS,
  TEXT_PROMPT_CHARS,
  chatErrorText,
  sentChatAttachments,
  validateAttachmentFile,
  type ChatAttachmentValidationCode,
} from './chatAttachments';
export { useChatAttachments, type ChatAttachmentsController } from './useChatAttachments';
