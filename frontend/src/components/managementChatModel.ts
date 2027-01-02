import type { Colleague, ManagementChannel } from '../api/types';
import type { TranslationKey } from '../i18n/ru';
import {
  chatStrings,
  sentChatAttachments,
  type ChatActivityItem,
  type ChatAttachmentDraft,
  type ChatAuthor,
  type ChatDetail,
  type ChatLang,
  type ChatMessageItem,
  type ChatModel,
} from '../shared/chat';
import { portraitForColleague } from '../shared/ui/portraits';

/** Статусы хода управленческого канала → подписи (как в прежнем ManagementChat). */
export const MANAGEMENT_STATUS_KEYS: Record<
  NonNullable<ManagementChannel['turn']>['status'],
  TranslationKey
> = {
  queued: 'mgchat.queued',
  running: 'mgchat.running',
  completed: 'mgchat.completed',
  blocked: 'mgchat.blocked',
  waiting_for_lead: 'mgchat.waiting',
};

/** Активные статусы хода: блокируют «Запросить ответ», дают кнопку «Остановить». */
export const MANAGEMENT_ACTIVE_STATUSES: Array<
  NonNullable<ManagementChannel['turn']>['status']
> = ['queued', 'running', 'waiting_for_lead'];

export type ManagementIntent = 'note' | 'request_reply' | 'reply';

export interface ManagementChatModelInput {
  channel: ManagementChannel;
  /** Уже склеенные older + channel.messages с дедупом по id (зона контроллера). */
  messages: ManagementChannel['messages'];
  /** Каталог коллег: источник портрета лида-коллеги. */
  colleagues: Colleague[];
  me: string | undefined;
  lang: ChatLang;
  t: (key: TranslationKey) => string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: (intent: ManagementIntent) => void;
  pending: boolean;
  /** Человеческий текст ошибки действия/отправки (этап E2); пусто — ошибки нет. */
  actionError: string;
  /** Черновики вложений композера (этап E2); без них строки и чипов нет. */
  drafts?: ChatAttachmentDraft[];
  /** Приём новых файлов; без него кнопка «+» и drop/paste недоступны. */
  onFiles?: (files: File[]) => void;
  /** Есть ли более старая страница: `page != null`, где page — cursor ?? channel.before. */
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onControl: (turn: NonNullable<ManagementChannel['turn']>, action: 'stop' | 'resume') => void;
  onRetry: () => void;
  title: string;
}

/**
 * Чистый адаптер управленческого чата к универсальному AppTrekChat
 * (UX-CHAT-02, этап B): переводит канал «Плана работ» в ChatModel без React,
 * хуков и сети — по образцу strategyChatModel.
 */
export function buildManagementChatModel(input: ManagementChatModelInput): ChatModel {
  const { channel, me, lang, t, pending } = input;
  const s = chatStrings(lang);
  const turn = channel.turn;
  const activeTurn = !!turn && MANAGEMENT_ACTIVE_STATUSES.includes(turn.status);

  const primaryIntent: ManagementIntent =
    channel.is_lead && turn?.status === 'waiting_for_lead'
      ? 'reply'
      : channel.owner
        ? 'request_reply'
        : 'note';

  const leadColleague = channel.lead_id
    ? input.colleagues.find((colleague) => colleague.participant_id === channel.lead_id)
    : undefined;

  const messages: ChatMessageItem[] = input.messages.map((message) => {
    const isLead = message.author_participant_id === channel.lead_id;
    const author: ChatAuthor = {
      id: message.author_participant_id,
      name: message.author_name ?? message.author_participant_id.slice(0, 8),
      kind: isLead ? 'colleague' : 'human',
    };
    // Портрет — только из каталога коллег по lead_id («один коллега — один
    // портрет»); без записи в каталоге портрета нет, как в прежнем чате.
    if (isLead && leadColleague) {
      author.portrait = portraitForColleague(leadColleague);
    }
    return {
      id: message.id,
      author,
      body: message.body,
      mine: message.author_participant_id === me,
      // Вложения истории канала (этап E2): миниатюры/чипы-ссылки под текстом.
      attachments: sentChatAttachments(message.attachments),
    };
  });

  const activity: ChatActivityItem[] = turn
    ? [
        {
          id: turn.id,
          label: `${t(MANAGEMENT_STATUS_KEYS[turn.status])}${turn.reason ? ` · ${turn.reason}` : ''}`,
          tone: turn.status === 'blocked' ? 'blocked' : 'progress',
          busy: turn.status === 'queued' || turn.status === 'running',
          actions:
            channel.owner && (activeTurn || turn.can_resume)
              ? [
                  {
                    id: 'control',
                    label: t(activeTurn ? 'mgchat.stop' : 'mgchat.resume'),
                    icon: activeTurn ? 'stop' : 'resume',
                    pending,
                    onClick: () => input.onControl(turn, activeTurn ? 'stop' : 'resume'),
                  },
                ]
              : undefined,
        },
      ]
    : [];

  const usage = turn?.usage;
  const technical: ChatDetail[] | undefined = usage
    ? [
        {
          label: t('mgchat.tokens'),
          value: `${usage.prompt_tokens ?? '—'} / ${usage.completion_tokens ?? '—'}`,
        },
        {
          label: t('mgchat.cost'),
          value:
            usage.cost_unknown || usage.cost_amount == null
              ? '—'
              : `${usage.cost_amount} ${usage.currency}`,
        },
      ]
    : undefined;

  const model: ChatModel = {
    title: input.title,
    participants: [],
    messages,
    hasOlder: input.hasOlder,
    loadingOlder: input.loadingOlder,
    onLoadOlder: input.onLoadOlder,
    activity,
    technical,
    error: input.actionError || null,
    loadError: false,
    onRetry: input.onRetry,
    empty: messages.length === 0
      ? { title: s.emptyTitle, description: s.emptyDescription }
      : undefined,
  };

  if (channel.active) {
    // Формула основного действия — как в прежних disabled кнопок:
    // reply — всегда при непустом черновике; request_reply — только владелец,
    // без активного хода, лид назначен и это не сам «я»; note — по черновику.
    // Этап E2: сообщение может состоять только из вложений — при пустом теле
    // нужно готовое вложение; черновики в загрузке/ошибке блокируют отправку.
    const drafts = input.drafts ?? [];
    const uploading = drafts.some((item) => item.status === 'uploading');
    const failed = drafts.some((item) => item.status === 'error');
    const hasReady = drafts.some((item) => item.status === 'ready');
    const canSend =
      (!!input.draft.trim() || hasReady) &&
      !uploading &&
      !failed &&
      !pending &&
      ((!channel.owner || primaryIntent === 'reply'
        ? true
        : !activeTurn && !!channel.lead_id && channel.lead_id !== me));
    model.composer = {
      value: input.draft,
      onChange: input.onDraftChange,
      onSend: () => input.onSend(primaryIntent),
      canSend,
      pending,
      label: t('mgchat.message'),
      placeholder: t('mgchat.message'),
      sendLabel: t(
        primaryIntent === 'reply'
          ? 'mgchat.reply'
          : primaryIntent === 'request_reply'
            ? 'mgchat.ask'
            : 'mgchat.note',
      ),
      maxLength: 30000,
      attachments: input.drafts,
      onFiles: input.onFiles,
      secondaryActions:
        primaryIntent !== 'note'
          ? [
              {
                id: 'note',
                label: t('mgchat.note'),
                onClick: () => input.onSend('note'),
                disabled: pending,
                pending,
              },
            ]
          : undefined,
    };
  } else {
    model.footerNotice = s.inactiveChat;
  }

  return model;
}
