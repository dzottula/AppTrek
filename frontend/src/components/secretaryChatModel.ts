import { describeReason } from '../api/errors';
import type {
  Colleague,
  SecretaryChannel,
  SecretaryParticipant,
  SecretaryTurn,
} from '../api/types';
import type { TranslationKey } from '../i18n/ru';
import {
  chatStrings,
  type ChatActivityItem,
  type ChatDetail,
  type ChatLang,
  type ChatMessageItem,
  type ChatModel,
  type ChatParticipant,
} from '../shared/chat';
import { portraitForParticipant } from '../shared/ui/portraits';

export const SECRETARY_STATUS_KEYS: Record<SecretaryTurn['status'], TranslationKey> = {
  queued: 'secretary.status.queued',
  running: 'secretary.status.running',
  completed: 'secretary.status.completed',
  blocked: 'secretary.status.blocked',
};

/** Ходы в работе: пока они есть, клиент опрашивает канал (~2 с). */
export const SECRETARY_ACTIVE_STATUSES: SecretaryTurn['status'][] = [
  'queued',
  'running',
];

export interface SecretaryChatModelInput {
  channel: SecretaryChannel;
  /**
   * Каталог коллег: единственный источник портрета для ИИ-участников
   * («один коллега — один портрет», UX-01.1), как в стратегической сессии.
   */
  colleagues?: Colleague[];
  me?: string;
  lang: ChatLang;
  t: (key: TranslationKey) => string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  canSend: boolean;
  pending: boolean;
  actionError: string;
  onLoadOlder: () => void;
  onOpenTeam: () => void;
  onRetry?: () => void;
}

const ROLE_KEYS: Record<string, TranslationKey> = {
  owner: 'strategy.role.owner',
  lead: 'strategy.role.lead',
  member: 'strategy.role.member',
};

/**
 * Чистый адаптер канала Даши к универсальному чату (UX-CHAT-01, §14 KNOW-04:
 * отдельный компонент чата запрещён): переводит канал secretary в модель
 * AppTrekChat без React, хуков и сети.
 */
export function buildSecretaryChatModel(input: SecretaryChatModelInput): ChatModel {
  const { channel, colleagues, me, lang, t, pending, actionError } = input;
  const s = chatStrings(lang);
  const { owner, lead, secretary } = channel.participants;

  const roleName = (person: SecretaryParticipant, fallback: TranslationKey): string =>
    person.participant_id
      ? person.name ?? t(fallback)
      : t(fallback);

  const roleLabelOf = (participantId: string): string => {
    if (secretary.participant_id === participantId) return t('secretary.role.secretary');
    if (lead.participant_id === participantId) return t(ROLE_KEYS.lead);
    if (owner.participant_id === participantId) return t(ROLE_KEYS.owner);
    return t(ROLE_KEYS.member);
  };

  const portraitOf = (person: SecretaryParticipant): string | undefined =>
    person.participant_id
      ? portraitForParticipant(
          { id: person.participant_id, kind: person.kind ?? 'internal' },
          colleagues,
        )
      : undefined;

  const kindOf = (participantId: string): string => {
    if (secretary.participant_id === participantId) return secretary.kind ?? 'internal';
    if (lead.participant_id === participantId) return lead.kind ?? 'internal';
    if (owner.participant_id === participantId) return owner.kind ?? 'internal';
    return 'internal';
  };

  const participants: ChatParticipant[] = [
    {
      id: 'secretary',
      name: roleName(secretary, 'secretary.role.secretary'),
      role: t('secretary.role.secretary'),
      portrait: portraitOf(secretary),
      available: secretary.available,
      reason: secretary.reason ? describeReason(secretary.reason, t) : null,
    },
    {
      id: 'lead',
      name: roleName(lead, 'strategy.role.lead'),
      role: t(ROLE_KEYS.lead),
      portrait: portraitOf(lead),
      available: lead.available,
      reason: lead.reason ? describeReason(lead.reason, t) : null,
    },
  ];

  const messages: ChatMessageItem[] = channel.messages.map((message) => {
    const mine = message.author_participant_id === me;
    const name = message.author_name ?? roleLabelOf(message.author_participant_id);
    const role = roleLabelOf(message.author_participant_id);
    const author = mine
      ? { id: message.author_participant_id, name, role, kind: 'human' as const }
      : {
          id: message.author_participant_id,
          name,
          role,
          portrait: portraitForParticipant(
            {
              id: message.author_participant_id,
              kind: kindOf(message.author_participant_id),
            },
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
    };
  });

  const activity: ChatActivityItem[] = channel.turns
    .filter((turn) => turn.status !== 'completed')
    .map((turn) => ({
      id: turn.id,
      label: t(SECRETARY_STATUS_KEYS[turn.status]),
      reason: turn.reason ? describeReason(turn.reason, t) : null,
      tone: turn.status === 'blocked' ? 'blocked' : 'progress',
      busy: SECRETARY_ACTIVE_STATUSES.includes(turn.status),
    }));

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
          { label: s.status, value: t(SECRETARY_STATUS_KEYS[usageTurn.status]) },
        ]
      : undefined;

  const notices: ChatModel['notices'] = [];
  if (!secretary.available) {
    notices.push({
      id: 'secretary-unavailable',
      text: `${t('secretary.unavailableNotice')} ${
        secretary.reason ? describeReason(secretary.reason, t) : ''
      }`.trim(),
      tone: 'warn',
    });
  }

  const footerNotice = !channel.owner
    ? t('secretary.ownerOnly')
    : !channel.active
      ? t('secretary.inactive')
      : undefined;

  const model: ChatModel = {
    title: t('secretary.title'),
    participants,
    participantsAction: { label: t('projectTab.team'), onClick: input.onOpenTeam },
    messages,
    activity,
    notices,
    technical,
    error: actionError || null,
    loadError: false,
    onRetry: input.onRetry,
    hasOlder: channel.before != null,
    onLoadOlder: input.onLoadOlder,
    empty: { title: s.emptyTitle, description: t('secretary.empty') },
  };

  if (channel.owner && channel.active) {
    model.composer = {
      value: input.draft,
      onChange: input.onDraftChange,
      onSend: input.onSend,
      canSend: input.canSend,
      disabled: pending,
      pending,
      label: t('secretary.message'),
      placeholder: t('secretary.placeholder'),
      maxLength: 30000,
    };
  }
  if (footerNotice) {
    model.footerNotice = footerNotice;
  }

  return model;
}
