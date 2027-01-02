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

/**
 * KNOW-04.2 (§1): формулировки причин хода Даши. Код совпадает с общими
 * кодами стратегических ходов, но смысл секретарский (например
 * stale_assignment — «секретарь переназначен»), поэтому описывается своей
 * таблицей поверх общего describeReason.
 */
const SECRETARY_TURN_REASON_KEYS: Record<string, TranslationKey> = {
  turn_stopped: 'secretary.reason.turn_stopped',
  max_steps: 'secretary.reason.max_steps',
  budget_exceeded: 'secretary.reason.budget_exceeded',
  model_unavailable: 'secretary.reason.model_unavailable',
  config_disabled: 'secretary.reason.config_disabled',
  delegation_revoked: 'secretary.reason.delegation_revoked',
  stale_assignment: 'secretary.reason.stale_assignment',
  membership_revoked: 'secretary.reason.membership_revoked',
  context_overflow: 'secretary.reason.context_overflow',
  worker_interrupted: 'secretary.reason.worker_interrupted',
};

const describeTurnReason = (
  code: string | null | undefined,
  t: (key: TranslationKey) => string,
): string => {
  if (!code) return '';
  const key = SECRETARY_TURN_REASON_KEYS[code];
  return key ? t(key) : describeReason(code, t);
};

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
  /** KNOW-04.2: остановка активного хода; без обработчика кнопка Stop не рисуется. */
  onStop?: () => void;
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

  /**
   * Ходы канала — и в работе, и завершённые (KNOW-04.2 §8): активные
   * показывают кнопку Stop, blocked — причину, completed — итог анализа.
   */
  const activity: ChatActivityItem[] = channel.turns.map((turn) => {
    if (turn.status === 'blocked') {
      return {
        id: turn.id,
        label:
          turn.reason === 'turn_stopped'
            ? t('secretary.status.stopped')
            : t('secretary.status.blocked'),
        reason: describeTurnReason(turn.reason, t) || null,
        tone: 'blocked',
        busy: false,
      };
    }
    if (turn.status === 'completed') {
      return {
        id: turn.id,
        label: t('secretary.status.analysisDone'),
        reason:
          turn.proposals_created > 0
            ? t('secretary.status.proposalsCreated').replace(
                '{count}',
                String(turn.proposals_created),
              )
            : t('secretary.status.noChanges'),
        busy: false,
      };
    }
    // queued/running: пока сервер не зафиксировал остановку, ход ещё идёт.
    const stopping = turn.stop_requested;
    return {
      id: turn.id,
      label: stopping
        ? t('secretary.status.stopping')
        : turn.status === 'queued'
          ? t('secretary.status.queued')
          : t('secretary.status.running'),
      reason: stopping ? null : describeTurnReason(turn.reason, t) || null,
      tone: 'progress',
      busy: !stopping,
      actions:
        !stopping && input.onStop
          ? [
              {
                id: 'stop',
                label: t('secretary.stop'),
                icon: 'stop',
                onClick: input.onStop,
                pending: input.pending,
              },
            ]
          : undefined,
    };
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
            label: t('secretary.usageCalls'),
            value: usage.calls != null ? String(usage.calls) : '—',
          },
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
