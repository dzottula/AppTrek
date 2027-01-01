import { describeReason } from '../api/errors';
import type {
  Attachment,
  Colleague,
  StrategyChannel,
  StrategyMessage,
  StrategyParticipant,
  StrategyTarget,
  StrategyTurn,
} from '../api/types';
import type { TranslationKey } from '../i18n/ru';
import {
  chatStrings,
  type ChatActivityItem,
  type ChatAddressee,
  type ChatAttachmentDraft,
  type ChatDetail,
  type ChatLang,
  type ChatMessageItem,
  type ChatModel,
  type ChatParticipant,
  type ChatSentAttachment,
  type ChatStrings,
} from '../shared/chat';
import { portraitForParticipant } from '../shared/ui/portraits';

export type StrategySendTarget = StrategyTarget | 'all';

export const STRATEGY_ROLE_KEYS: Record<string, TranslationKey> = {
  owner: 'strategy.role.owner',
  lead: 'strategy.role.lead',
  advisor: 'strategy.role.advisor',
  member: 'strategy.role.member',
};

export const STRATEGY_TARGET_KEYS: Record<StrategyTarget, TranslationKey> = {
  lead: 'strategy.role.lead',
  advisor: 'strategy.role.advisor',
};

export const STRATEGY_STATUS_KEYS: Record<StrategyTurn['status'], TranslationKey> = {
  queued: 'strategy.status.queued',
  running: 'strategy.status.running',
  completed: 'strategy.status.completed',
  blocked: 'strategy.status.blocked',
  waiting_for_lead: 'strategy.status.waiting',
};

export const STRATEGY_ACTIVE_STATUSES: StrategyTurn['status'][] = [
  'queued',
  'running',
  'waiting_for_lead',
];

export interface StrategyChatModelInput {
  channel: StrategyChannel;
  /**
   * Каталог коллег: единственный источник портрета для ИИ-участников
   * («один коллега — один портрет», UX-01.1). Без него портрет подбирается
   * хэшем по participant_id — прежнее поведение.
   */
  colleagues?: Colleague[];
  me?: string;
  lang: ChatLang;
  t: (key: TranslationKey) => string;
  target: StrategySendTarget;
  onTargetChange: (target: StrategySendTarget) => void;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  canSend: boolean;
  pending: boolean;
  actionError: string;
  /** Черновики вложений композера (этап UX-CHAT-02 D); без них строки нет. */
  drafts?: ChatAttachmentDraft[];
  /** Приём новых файлов; без него кнопка «+» и drop/paste недоступны. */
  onFiles?: (files: File[]) => void;
  onLoadOlder: () => void;
  onControlTurn: (turn: StrategyTurn, action: 'stop' | 'resume') => void;
  onOpenTeam: () => void;
  onRetry?: () => void;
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
function sentAttachmentsOf(message: StrategyMessage): ChatSentAttachment[] | undefined {
  if (!message.attachments || message.attachments.length === 0) {
    return undefined;
  }
  return message.attachments.map(
    (attachment: Attachment): ChatSentAttachment => ({
      id: attachment.id,
      filename: attachment.filename,
      mime: attachment.mime,
      kind: attachment.kind,
      sizeBytes: attachment.size_bytes,
      url: `/api/v1/attachments/${attachment.id}/content`,
    }),
  );
}

/**
 * Чистый адаптер стратегической сессии к универсальному чату (UX-CHAT-01):
 * переводит канал стратегии в модель AppTrekChat без React, хуков и сети.
 */
export function buildStrategyChatModel(input: StrategyChatModelInput): ChatModel {
  const { channel, colleagues, me, lang, t, target, pending, actionError } = input;
  const s = chatStrings(lang);
  const { lead, advisor } = channel.participants;

  const roleLabel = (role: string): string =>
    t(STRATEGY_ROLE_KEYS[role] ?? 'strategy.role.member');

  const portraitOf = (person: StrategyParticipant): string | undefined =>
    person.participant_id
      ? portraitForParticipant(
          { id: person.participant_id, kind: person.kind ?? 'internal' },
          colleagues,
        )
      : undefined;

  const reasonText = (person: StrategyParticipant): string | null =>
    person.reason ? describeReason(person.reason, t) : null;

  const kindOf = (id: string): string => {
    if (lead.participant_id === id) return lead.kind ?? 'internal';
    if (advisor.participant_id === id) return advisor.kind ?? 'internal';
    return 'internal';
  };

  const participantOf = (role: StrategyTarget, person: StrategyParticipant): ChatParticipant => {
    const roleName = t(STRATEGY_TARGET_KEYS[role]);
    if (person.participant_id) {
      return {
        id: role,
        name: person.name ?? roleName,
        role: roleName,
        portrait: portraitOf(person),
        available: person.available,
        reason: reasonText(person),
      };
    }
    return {
      id: role,
      name: t('strategy.notAssigned'),
      role: roleName,
      missing: true,
      available: false,
      reason: reasonText(person),
      assign: { label: s.assign, onClick: input.onOpenTeam },
    };
  };

  const participants: ChatParticipant[] = [
    participantOf('lead', lead),
    participantOf('advisor', advisor),
  ];

  const participantsAction = {
    label: t('projectTab.team'),
    onClick: input.onOpenTeam,
  };

  const messages: ChatMessageItem[] = channel.messages.map((message) => {
    const mine = message.author_participant_id === me;
    const name = message.author_name ?? roleLabel(message.author_role);
    const role = roleLabel(message.author_role);
    const author = mine
      ? { id: message.author_participant_id, name, role, kind: 'human' as const }
      : {
          id: message.author_participant_id,
          name,
          role,
          portrait: portraitForParticipant(
            { id: message.author_participant_id, kind: kindOf(message.author_participant_id) },
            colleagues,
          ),
          kind: 'colleague' as const,
        };
    return {
      id: message.id,
      author,
      body: message.body,
      createdAt: message.created_at,
      mine,
      attachments: sentAttachmentsOf(message),
    };
  });

  const addressees: ChatAddressee[] | undefined = channel.owner && channel.active
    ? [
        {
          id: 'all',
          label: t('strategy.toAll'),
          available: !!lead.available && !!advisor.available,
          reason: !lead.available ? reasonText(lead) : reasonText(advisor),
        },
        {
          id: 'lead',
          label: `${t('strategy.role.lead')} · ${
            lead.participant_id ? lead.name ?? t('strategy.notAssigned') : t('strategy.notAssigned')
          }`,
          available: !!lead.available,
          reason: reasonText(lead),
        },
        {
          id: 'advisor',
          label: `${t('strategy.role.advisor')} · ${
            advisor.participant_id
              ? advisor.name ?? t('strategy.notAssigned')
              : t('strategy.notAssigned')
          }`,
          available: !!advisor.available,
          reason: reasonText(advisor),
        },
      ]
    : undefined;

  const activity: ChatActivityItem[] = channel.turns
    .filter((turn) => turn.status !== 'completed')
    .map((turn) => {
      const busy = STRATEGY_ACTIVE_STATUSES.includes(turn.status);
      const targetName = t(STRATEGY_TARGET_KEYS[turn.target]);
      const item: ChatActivityItem = {
        id: turn.id,
        label: `${targetName} · ${t(STRATEGY_STATUS_KEYS[turn.status])}`,
        reason: turn.reason ? describeReason(turn.reason, t) : null,
        tone: turn.status === 'blocked' ? 'blocked' : 'progress',
        busy,
      };
      if (channel.owner && (busy || turn.can_resume)) {
        item.actions = [
          {
            id: 'control',
            label: t(busy ? 'mgchat.stop' : 'mgchat.resume'),
            icon: busy ? 'stop' : 'resume',
            pending,
            disabled: pending,
            onClick: () => input.onControlTurn(turn, busy ? 'stop' : 'resume'),
          },
        ];
      }
      return item;
    });

  const usageTurn = channel.turns
    .slice()
    .reverse()
    .find((turn) => Boolean(turn.usage));
  const usage = usageTurn?.usage ?? null;
  const technical: ChatDetail[] | undefined =
    usageTurn && usage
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
          { label: s.status, value: t(STRATEGY_STATUS_KEYS[usageTurn.status]) },
        ]
      : undefined;

  const notices: ChatModel['notices'] = [];
  if (lead.participant_id && lead.reason === 'human_participant') {
    notices.push({ id: 'human-lead', text: t('strategy.humanLead') });
  }
  if (advisor.participant_id && advisor.reason === 'human_participant') {
    notices.push({ id: 'human-advisor', text: t('strategy.humanAdvisor') });
  }

  const footerNotice =
    channel.active && !channel.owner
      ? t('strategy.ownerOnly')
      : !channel.active
        ? t('strategy.inactive')
        : undefined;

  const model: ChatModel = {
    title: t('strategy.title'),
    participants,
    participantsAction,
    messages,
    addressees,
    addresseeId: target,
    onAddresseeChange: (id) => input.onTargetChange(id as StrategySendTarget),
    activity,
    notices,
    technical,
    error: actionError || null,
    loadError: false,
    onRetry: input.onRetry,
    hasOlder: channel.before != null,
    onLoadOlder: input.onLoadOlder,
    empty: { title: s.emptyTitle, description: t('strategy.empty') },
  };

  if (channel.owner && channel.active) {
    model.composer = {
      value: input.draft,
      onChange: input.onDraftChange,
      onSend: input.onSend,
      canSend: input.canSend,
      disabled: pending,
      pending,
      label: t('strategy.message'),
      maxLength: 30000,
      attachments: input.drafts,
      onFiles: input.onFiles,
    };
  }
  if (footerNotice) {
    model.footerNotice = footerNotice;
  }

  return model;
}
