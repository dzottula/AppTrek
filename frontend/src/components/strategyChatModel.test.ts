import { describe, expect, it, vi } from 'vitest';
import type { StrategyChannel, StrategyParticipant, StrategyTurn } from '../api/types';
import { ru, type TranslationKey } from '../i18n/ru';
import { chatStrings } from '../shared/chat';
import { portraitForParticipant } from '../shared/ui/portraits';
import { makeColleague } from '../test-utils';
import {
  buildStrategyChatModel,
  chatErrorText,
  STRATEGY_ACTIVE_STATUSES,
  type StrategyChatModelInput,
} from './strategyChatModel';

const t = (key: TranslationKey): string => ru[key];
const s = chatStrings('ru');

const person = (overrides: Partial<StrategyParticipant> = {}): StrategyParticipant => ({
  target: 'lead',
  participant_id: 'lead1',
  name: 'Виктор',
  kind: 'internal',
  available: true,
  reason: null,
  ...overrides,
});

function makeChannel(overrides: Partial<StrategyChannel> = {}): StrategyChannel {
  return {
    id: 'd1',
    owner: true,
    active: true,
    lead_version: 2,
    advisor_version: 1,
    lead_id: 'lead1',
    advisor_id: 'adv1',
    participants: {
      lead: person({ target: 'lead' }),
      advisor: person({ target: 'advisor', participant_id: 'adv1', name: 'Лев' }),
    },
    messages: [],
    before: null,
    turns: [],
    ...overrides,
  };
}

function input(overrides: Partial<StrategyChatModelInput> = {}): StrategyChatModelInput {
  return {
    channel: makeChannel(),
    me: 'me1',
    lang: 'ru',
    t,
    target: 'all',
    onTargetChange: vi.fn(),
    draft: '',
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    canSend: false,
    pending: false,
    actionError: '',
    onLoadOlder: vi.fn(),
    onControlTurn: vi.fn(),
    onOpenTeam: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
}

describe('buildStrategyChatModel', () => {
  it('персонализирует роли: назначенные участники и плашка «Назначить»', () => {
    const onOpenTeam = vi.fn();
    const model = buildStrategyChatModel(input({
      onOpenTeam,
      channel: makeChannel({
        participants: {
          lead: person({ target: 'lead' }),
          advisor: person({ target: 'advisor', participant_id: null, name: null, kind: null, available: false, reason: 'advisor_missing' }),
        },
      }),
    }));

    expect(model.title).toBe(ru['strategy.title']);
    expect(model.participantsAction).toEqual({ label: ru['projectTab.team'], onClick: onOpenTeam });

    const [lead, advisor] = model.participants;
    expect(lead).toMatchObject({
      id: 'lead', name: 'Виктор', role: ru['strategy.role.lead'], available: true, reason: null,
    });
    expect(lead.portrait).toBe(portraitForParticipant({ id: 'lead1', kind: 'internal' }));

    expect(advisor).toMatchObject({
      id: 'advisor', name: ru['strategy.notAssigned'], role: ru['strategy.role.advisor'],
      missing: true, available: false, reason: ru['strategy.reason.advisor_missing'],
    });
    expect(advisor.missing).toBe(true);
    expect(advisor.assign?.label).toBe('Назначить');
    advisor.assign?.onClick();
    expect(onOpenTeam).toHaveBeenCalledTimes(1);
  });

  it('берёт имя по умолчанию из роли и портрет коллеги-автора', () => {
    const model = buildStrategyChatModel(input({
      channel: makeChannel({
        messages: [
          { id: 'm1', author_participant_id: 'me1', author_name: 'Я', author_role: 'owner',
            body: 'моё', created_at: '2026-12-29T10:00:00Z' },
          { id: 'm2', author_participant_id: 'lead1', author_name: null, author_role: 'lead',
            body: 'ответ', created_at: null },
          { id: 'm3', author_participant_id: 'ghost', author_name: null, author_role: 'member',
            body: 'чужое', created_at: null },
        ],
      }),
    }));

    const [mine, lead, ghost] = model.messages;
    expect(mine.mine).toBe(true);
    expect(mine.author).toEqual({ id: 'me1', name: 'Я', role: ru['strategy.role.owner'], kind: 'human' });
    expect(mine.createdAt).toBe('2026-12-29T10:00:00Z');

    expect(lead.mine).toBe(false);
    expect(lead.author).toMatchObject({
      id: 'lead1', name: ru['strategy.role.lead'], role: ru['strategy.role.lead'], kind: 'colleague',
    });
    expect(lead.author?.portrait).toBe(portraitForParticipant({ id: 'lead1', kind: 'internal' }));

    expect(ghost.author).toMatchObject({
      id: 'ghost', name: ru['strategy.role.member'], role: ru['strategy.role.member'], kind: 'colleague',
    });
    expect(ghost.author?.portrait).toBe(portraitForParticipant({ id: 'ghost', kind: 'internal' }));
  });

  it('отключает «Всем участникам» при одном недоступном и передаёт причину', () => {
    const onTargetChange = vi.fn();
    const model = buildStrategyChatModel(input({
      onTargetChange,
      channel: makeChannel({
        participants: {
          lead: person({ target: 'lead' }),
          advisor: person({ target: 'advisor', participant_id: 'adv1', name: 'Лев', available: false, reason: 'participant_unavailable' }),
        },
      }),
    }));

    expect(model.addressees?.map((item) => item.id)).toEqual(['all', 'lead', 'advisor']);
    const [all, lead, advisor] = model.addressees ?? [];
    expect(all.available).toBe(false);
    expect(all.reason).toBe(ru['strategy.reason.participant_unavailable']);
    expect(all).toMatchObject({ label: ru['strategy.toAll'] });
    expect(lead).toMatchObject({
      label: `${ru['strategy.role.lead']} · Виктор`, available: true, reason: null,
    });
    expect(advisor).toMatchObject({
      label: `${ru['strategy.role.advisor']} · Лев`,
      available: false,
      reason: ru['strategy.reason.participant_unavailable'],
    });

    expect(model.addresseeId).toBe('all');
    model.onAddresseeChange?.('advisor');
    expect(onTargetChange).toHaveBeenCalledWith('advisor');
  });

  it('не даёт адресатов, ввода и действий не-владельцу и в архиве', () => {
    const notOwner = buildStrategyChatModel(input({ channel: makeChannel({ owner: false }) }));
    expect(notOwner.addressees).toBeUndefined();
    expect(notOwner.composer).toBeUndefined();
    expect(notOwner.footerNotice).toBe(ru['strategy.ownerOnly']);

    const archived = buildStrategyChatModel(input({ channel: makeChannel({ active: false }) }));
    expect(archived.addressees).toBeUndefined();
    expect(archived.composer).toBeUndefined();
    expect(archived.footerNotice).toBe(ru['strategy.inactive']);

    const owner = buildStrategyChatModel(input());
    expect(owner.composer).toMatchObject({
      value: '', canSend: false, disabled: false, pending: false,
      label: ru['strategy.message'], maxLength: 30000,
    });
    expect(owner.footerNotice).toBeUndefined();
  });

  it('показывает активность без completed, с busy и действиями stop/resume', () => {
    const onControlTurn = vi.fn();
    const turns: StrategyTurn[] = [
      { id: 'done', target: 'lead', generation: 'g0', status: 'completed',
        reason: null, can_resume: false, usage: null },
      { id: 'run', target: 'advisor', generation: 'g1', status: 'running',
        reason: null, can_resume: false, usage: null },
      { id: 'blocked', target: 'lead', generation: 'g2', status: 'blocked',
        reason: 'budget_exceeded', can_resume: true, usage: null },
    ];
    const model = buildStrategyChatModel(input({
      onControlTurn,
      channel: makeChannel({ turns }),
      pending: false,
    }));

    expect(STRATEGY_ACTIVE_STATUSES).toContain('running');
    expect(model.activity?.map((item) => item.id)).toEqual(['run', 'blocked']);

    const [running, blocked] = model.activity ?? [];
    expect(running).toMatchObject({
      label: `${ru['strategy.role.advisor']} · ${ru['strategy.status.running']}`,
      tone: 'progress',
      busy: true,
    });
    expect(running.actions).toHaveLength(1);
    expect(running.actions?.[0]).toMatchObject({
      id: 'control', label: ru['mgchat.stop'], icon: 'stop', disabled: false,
    });
    running.actions?.[0].onClick();
    expect(onControlTurn).toHaveBeenLastCalledWith(turns[1], 'stop');

    expect(blocked).toMatchObject({
      label: `${ru['strategy.role.lead']} · ${ru['strategy.status.blocked']}`,
      reason: ru['strategy.reason.budget_exceeded'],
      tone: 'blocked',
      busy: false,
    });
    expect(blocked.actions?.[0]).toMatchObject({ label: ru['mgchat.resume'], icon: 'resume' });
    blocked.actions?.[0].onClick();
    expect(onControlTurn).toHaveBeenLastCalledWith(turns[2], 'resume');
  });

  it('не даёт действий хода не-владельцу', () => {
    const model = buildStrategyChatModel(input({
      channel: makeChannel({
        owner: false,
        turns: [
          { id: 'run', target: 'advisor', generation: 'g1', status: 'queued',
            reason: null, can_resume: false, usage: null },
          { id: 'blocked', target: 'lead', generation: 'g2', status: 'blocked',
            reason: null, can_resume: true, usage: null },
        ],
      }),
      pending: true,
    }));
    expect(model.activity).toHaveLength(2);
    expect(model.activity?.every((item) => item.actions === undefined)).toBe(true);
  });

  it('заполняет technical только при наличии usage', () => {
    const noUsage = buildStrategyChatModel(input({
      channel: makeChannel({
        turns: [{ id: 'c', target: 'lead', generation: 'g', status: 'completed',
          reason: null, can_resume: false, usage: null }],
      }),
    }));
    expect(noUsage.technical).toBeUndefined();

    const model = buildStrategyChatModel(input({
      channel: makeChannel({
        turns: [
          { id: 'old', target: 'lead', generation: 'g1', status: 'completed',
            reason: null, can_resume: false,
            usage: { prompt_tokens: 1, completion_tokens: 2, cost_amount: '1.000000', currency: 'USD', cost_unknown: false } },
          { id: 'last', target: 'advisor', generation: 'g2', status: 'completed',
            reason: null, can_resume: false,
            usage: { prompt_tokens: 12, completion_tokens: 34, cost_amount: '0.010000', currency: 'USD', cost_unknown: false } },
          { id: 'none', target: 'advisor', generation: 'g3', status: 'completed',
            reason: null, can_resume: false, usage: null },
        ],
      }),
    }));
    expect(model.technical).toEqual([
      { label: ru['mgchat.tokens'], value: '12 / 34' },
      { label: ru['mgchat.cost'], value: '0.010000 USD' },
      { label: 'Статус', value: ru['strategy.status.completed'] },
    ]);
  });

  it('собирает подсказки о человеке-участнике, пустое состояние и ошибку', () => {
    const model = buildStrategyChatModel(input({
      actionError: 'сбой',
      channel: makeChannel({
        before: 5,
        participants: {
          lead: person({ target: 'lead', reason: 'human_participant' }),
          advisor: person({ target: 'advisor', participant_id: 'adv1', name: 'Лев', reason: 'human_participant' }),
        },
      }),
    }));
    expect(model.notices?.map((notice) => notice.id)).toEqual(['human-lead', 'human-advisor']);
    expect(model.notices?.[0].text).toBe(ru['strategy.humanLead']);
    expect(model.notices?.[1].text).toBe(ru['strategy.humanAdvisor']);
    expect(model.empty).toEqual({ title: 'Начните разговор', description: ru['strategy.empty'] });
    expect(model.error).toBe('сбой');
    expect(model.loadError).toBe(false);
    expect(model.hasOlder).toBe(true);
    expect(buildStrategyChatModel(input()).error).toBeNull();
  });

  it('передаёт загрузку старых сообщений и повтор загрузки', () => {
    const onLoadOlder = vi.fn();
    const onRetry = vi.fn();
    const model = buildStrategyChatModel(input({
      onLoadOlder,
      onRetry,
      actionError: '',
      channel: makeChannel({ before: 5 }),
    }));
    expect(model.hasOlder).toBe(true);
    model.onLoadOlder?.();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(model.error).toBeNull();
    model.onRetry?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('берёт портрет из portrait_path коллеги и для панели, и для автора сообщения', () => {
    const colleagues = [
      makeColleague({
        id: 'col-lead', name: 'Елена Крылова', handle: 'elena',
        portrait_path: '/portraits/p11.webp', participant_id: 'lead1',
      }),
    ];
    const model = buildStrategyChatModel(input({
      colleagues,
      channel: makeChannel({
        messages: [
          { id: 'm1', author_participant_id: 'lead1', author_name: 'Елена Крылова',
            author_role: 'lead', body: 'план', created_at: null },
          { id: 'm2', author_participant_id: 'ghost', author_name: 'Без каталога',
            author_role: 'member', body: 'сирота', created_at: null },
        ],
      }),
    }));

    const [lead] = model.participants;
    expect(lead.portrait).toBe('/portraits/p11.webp');

    const [author, ghost] = model.messages;
    expect(author.author?.portrait).toBe('/portraits/p11.webp');
    // Участник вне каталога коллег остаётся на резервном хэше по participant_id.
    expect(ghost.author?.portrait).toBe(portraitForParticipant({ id: 'ghost', kind: 'internal' }));
    expect(ghost.author?.portrait).not.toBe('/portraits/p11.webp');
  });

  it('вложения истории: attachments сообщения → ChatSentAttachment со ссылкой на содержимое', () => {
    const model = buildStrategyChatModel(input({
      channel: makeChannel({
        messages: [
          { id: 'm1', author_participant_id: 'me1', author_name: 'Я', author_role: 'owner',
            body: 'файл прилагаю', created_at: null,
            attachments: [
              { id: 'att-1', filename: 'schema.png', mime: 'image/png', kind: 'image',
                size_bytes: 2048, sha256: 'a'.repeat(64) },
              { id: 'att-2', filename: 'report.md', mime: 'text/markdown', kind: 'text',
                size_bytes: 4096, sha256: 'b'.repeat(64) },
            ] },
          { id: 'm2', author_participant_id: 'lead1', author_name: null, author_role: 'lead',
            body: 'без вложений', created_at: null },
        ],
      }),
    }));

    const [withFiles, without] = model.messages;
    // Этап E2: у вложений ленты появился textChars (для изображений null).
    expect(withFiles.attachments).toEqual([
      { id: 'att-1', filename: 'schema.png', mime: 'image/png', kind: 'image',
        sizeBytes: 2048, textChars: null, url: '/api/v1/attachments/att-1/content' },
      { id: 'att-2', filename: 'report.md', mime: 'text/markdown', kind: 'text',
        sizeBytes: 4096, textChars: null, url: '/api/v1/attachments/att-2/content' },
    ]);
    expect(without.attachments).toBeUndefined();
  });

  it('композер прокидывает черновики вложений и приёмник файлов; без них поля пусты', () => {
    const onFiles = vi.fn();
    const drafts = [
      { id: 'd1', filename: 'a.txt', mime: 'text/plain', sizeBytes: 3, kind: 'text' as const,
        status: 'uploading' as const, previewUrl: null, error: null, onRemove: vi.fn() },
    ];
    const withDrafts = buildStrategyChatModel(input({ drafts, onFiles }));
    expect(withDrafts.composer?.attachments).toEqual(drafts);
    withDrafts.composer?.onFiles?.([new File(['x'], 'a.txt', { type: 'text/plain' })]);
    expect(onFiles).toHaveBeenCalledTimes(1);

    const plain = buildStrategyChatModel(input());
    expect(plain.composer?.attachments).toBeUndefined();
    expect(plain.composer?.onFiles).toBeUndefined();
  });

  it('chatErrorText: блочный маппинг кодов вложений, иначе запасной текст', () => {
    expect(chatErrorText(s, 'attachment_unsupported_type', 'x')).toBe(s.unsupportedType);
    expect(chatErrorText(s, 'attachment_too_large', 'x')).toBe(s.fileTooLarge);
    expect(chatErrorText(s, 'attachment_limit', 'x')).toBe(s.attachmentLimit);
    expect(chatErrorText(s, 'attachment_invalid', 'x')).toBe(s.uploadFailed);
    expect(chatErrorText(s, 'attachment_conflict', 'x')).toBe(s.uploadFailed);
    expect(chatErrorText(s, 'upload_failed', 'x')).toBe(s.uploadFailed);
    expect(chatErrorText(s, 'vision_unsupported', 'x')).toBe(s.visionUnsupported);
    expect(chatErrorText(s, null, 'запасной')).toBe('запасной');
    expect(chatErrorText(s, 'http_500', 'запасной')).toBe('запасной');
  });
});
