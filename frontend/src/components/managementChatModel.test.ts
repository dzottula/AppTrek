import { describe, expect, it, vi } from 'vitest';
import type { Colleague, ManagementChannel } from '../api/types';
import { ru, type TranslationKey } from '../i18n/ru';
import { chatStrings } from '../shared/chat';
import { makeColleague } from '../test-utils';
import { buildManagementChatModel, type ManagementChatModelInput } from './managementChatModel';

const t = (key: TranslationKey): string => ru[key];
const s = chatStrings('ru');

type Turn = NonNullable<ManagementChannel['turn']>;
type Usage = NonNullable<Turn['usage']>;

const turnOf = (overrides: Partial<Turn> = {}): Turn => ({
  id: 'turn-1',
  generation: 'g1',
  status: 'queued',
  reason: null,
  can_resume: false,
  usage: null,
  ...overrides,
});

const usageOf = (overrides: Partial<Usage> = {}): Usage => ({
  prompt_tokens: 12,
  completion_tokens: 34,
  cost_amount: '0.010000',
  currency: 'USD',
  cost_unknown: false,
  ...overrides,
});

function makeChannel(overrides: Partial<ManagementChannel> = {}): ManagementChannel {
  return {
    id: 'chat',
    lead_version: 2,
    owner: true,
    is_lead: false,
    lead_id: 'lead-lead1',
    active: true,
    messages: [],
    before: null,
    turn: null,
    ...overrides,
  };
}

function input(overrides: Partial<ManagementChatModelInput> = {}): ManagementChatModelInput {
  return {
    channel: makeChannel(),
    messages: [],
    colleagues: [],
    me: 'me1',
    lang: 'ru',
    t,
    draft: '',
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    pending: false,
    actionError: '',
    hasOlder: false,
    loadingOlder: false,
    onLoadOlder: vi.fn(),
    onControl: vi.fn(),
    onRetry: vi.fn(),
    title: ru['mgchat.title'],
    ...overrides,
  };
}

describe('buildManagementChatModel', () => {
  it('primaryIntent: reply при ожидании ответа лида, request_reply владельцу, note остальным', () => {
    const onSend = vi.fn();

    const lead = buildManagementChatModel(input({
      onSend,
      channel: makeChannel({ is_lead: true, owner: false, turn: turnOf({ status: 'waiting_for_lead' }) }),
    }));
    expect(lead.composer?.sendLabel).toBe(ru['mgchat.reply']);
    lead.composer?.onSend();
    expect(onSend).toHaveBeenLastCalledWith('reply');

    const owner = buildManagementChatModel(input({ onSend }));
    expect(owner.composer?.sendLabel).toBe(ru['mgchat.ask']);
    owner.composer?.onSend();
    expect(onSend).toHaveBeenLastCalledWith('request_reply');

    const stranger = buildManagementChatModel(input({
      onSend,
      channel: makeChannel({ owner: false, is_lead: false }),
    }));
    expect(stranger.composer?.sendLabel).toBe(ru['mgchat.note']);
    stranger.composer?.onSend();
    expect(onSend).toHaveBeenLastCalledWith('note');
  });

  it('canSend: пустой черновик, pending, активный ход, нет лида и лид === «я» блокируют', () => {
    const draft = 'Что дальше?';
    expect(buildManagementChatModel(input({ draft })).composer?.canSend).toBe(true);

    expect(buildManagementChatModel(input({ draft, pending: true })).composer?.canSend).toBe(false);
    expect(buildManagementChatModel(input({ draft: '   ' })).composer?.canSend).toBe(false);

    const running = makeChannel({ turn: turnOf({ status: 'running' }) });
    expect(buildManagementChatModel(input({ draft, channel: running })).composer?.canSend).toBe(false);

    expect(buildManagementChatModel(input({
      draft,
      channel: makeChannel({ lead_id: null }),
    })).composer?.canSend).toBe(false);
    expect(buildManagementChatModel(input({
      draft,
      channel: makeChannel({ lead_id: 'me1' }),
    })).composer?.canSend).toBe(false);
  });

  it('canSend: reply доступен при ожидании (и владельцу-лиду); note для лида вне ожидания и во время хода', () => {
    const draft = 'Ответ руководителя';
    const waiting = makeChannel({
      is_lead: true,
      owner: false,
      turn: turnOf({ status: 'waiting_for_lead' }),
    });
    expect(buildManagementChatModel(input({ draft, channel: waiting })).composer?.canSend).toBe(true);

    const ownerWaiting = makeChannel({
      is_lead: true,
      owner: true,
      turn: turnOf({ status: 'waiting_for_lead' }),
    });
    expect(buildManagementChatModel(input({ draft, channel: ownerWaiting })).composer?.canSend).toBe(true);

    const idleLead = makeChannel({
      is_lead: true,
      owner: false,
      lead_id: 'me1',
      turn: turnOf({ status: 'completed' }),
    });
    const idle = buildManagementChatModel(input({ draft, channel: idleLead }));
    expect(idle.composer?.sendLabel).toBe(ru['mgchat.note']);
    expect(idle.composer?.canSend).toBe(true);

    // Заметка — как и прежде, доступна и во время активного хода.
    const noteDuringTurn = makeChannel({ owner: false, turn: turnOf({ status: 'running' }) });
    expect(buildManagementChatModel(input({ draft, channel: noteDuringTurn })).composer?.canSend).toBe(true);
  });

  it('secondaryActions: «Сохранить заметку» у reply/request_reply, у note её нет; pending блокирует', () => {
    const onSend = vi.fn();
    const owner = buildManagementChatModel(input({ onSend, draft: 'x' }));
    expect(owner.composer?.secondaryActions).toHaveLength(1);
    const note = owner.composer?.secondaryActions?.[0];
    expect(note).toMatchObject({ id: 'note', label: ru['mgchat.note'], disabled: false, pending: false });
    note?.onClick();
    expect(onSend).toHaveBeenCalledWith('note');

    const lead = buildManagementChatModel(input({
      channel: makeChannel({ is_lead: true, owner: false, turn: turnOf({ status: 'waiting_for_lead' }) }),
    }));
    expect(lead.composer?.secondaryActions).toHaveLength(1);
    expect(lead.composer?.secondaryActions?.[0]).toMatchObject({ id: 'note' });

    expect(buildManagementChatModel(input({ channel: makeChannel({ owner: false }) }))
      .composer?.secondaryActions).toBeUndefined();

    const busy = buildManagementChatModel(input({ draft: 'x', pending: true }));
    expect(busy.composer?.secondaryActions?.[0]).toMatchObject({ id: 'note', disabled: true, pending: true });
  });

  it('сообщения: mine, автор-коллега по lead_id, фолбэк имени на 8 символов, портрет из каталога', () => {
    const colleagues: Colleague[] = [
      makeColleague({
        id: 'col-lead',
        name: 'Елена Крылова',
        handle: 'elena',
        portrait_path: '/portraits/p11.webp',
        participant_id: 'lead-lead1',
      }),
    ];
    const model = buildManagementChatModel(input({
      colleagues,
      me: 'me1',
      messages: [
        { id: 'm1', author_name: 'Я', author_participant_id: 'me1', body: 'моё' },
        { id: 'm2', author_name: null, author_participant_id: 'lead-lead1', body: 'ответ' },
        { id: 'm3', author_name: 'Гость', author_participant_id: 'ghost0123456789', body: 'чужое' },
      ],
    }));

    expect(model.messages).toHaveLength(3);
    const [mine, lead, ghost] = model.messages;
    expect(mine.mine).toBe(true);
    expect(mine.author).toMatchObject({ id: 'me1', name: 'Я', kind: 'human' });
    // В ManagementChannel.messages времени нет — createdAt не задаётся.
    expect(mine.createdAt).toBeUndefined();

    expect(lead.mine).toBe(false);
    expect(lead.author).toMatchObject({
      id: 'lead-lead1',
      name: 'lead-lea',
      kind: 'colleague',
    });
    expect(lead.author?.portrait).toBe('/portraits/p11.webp');

    expect(ghost.mine).toBe(false);
    expect(ghost.author).toMatchObject({ id: 'ghost0123456789', name: 'Гость', kind: 'human' });
    expect(ghost.author?.portrait).toBeUndefined();

    // Лид без записи в каталоге коллег — без портрета, как в прежнем чате.
    const noCatalog = buildManagementChatModel(input({
      messages: [{ id: 'm9', author_name: null, author_participant_id: 'lead-lead1', body: 'x' }],
    }));
    expect(noCatalog.messages[0].author?.kind).toBe('colleague');
    expect(noCatalog.messages[0].author?.portrait).toBeUndefined();
  });

  it('activity: метки статусов, busy и reason; stop/resume только владельцу', () => {
    const onControl = vi.fn();

    const queuedChannel = makeChannel({ turn: turnOf({ status: 'queued' }) });
    const queued = buildManagementChatModel(input({ onControl, channel: queuedChannel }));
    expect(queued.activity).toHaveLength(1);
    expect(queued.activity?.[0]).toMatchObject({
      id: 'turn-1',
      label: ru['mgchat.queued'],
      tone: 'progress',
      busy: true,
    });
    expect(queued.activity?.[0].actions?.[0]).toMatchObject({
      id: 'control',
      label: ru['mgchat.stop'],
      icon: 'stop',
      pending: false,
    });
    queued.activity?.[0].actions?.[0].onClick();
    expect(onControl).toHaveBeenLastCalledWith(queuedChannel.turn, 'stop');

    const running = buildManagementChatModel(input({
      channel: makeChannel({ turn: turnOf({ status: 'running' }) }),
    }));
    expect(running.activity?.[0]).toMatchObject({ label: ru['mgchat.running'], busy: true });

    const waiting = buildManagementChatModel(input({
      channel: makeChannel({ turn: turnOf({ status: 'waiting_for_lead' }) }),
    }));
    expect(waiting.activity?.[0]).toMatchObject({
      label: ru['mgchat.waiting'],
      tone: 'progress',
      busy: false,
    });
    // waiting_for_lead — активный ход: владельцу доступна остановка.
    expect(waiting.activity?.[0].actions?.[0]).toMatchObject({ label: ru['mgchat.stop'], icon: 'stop' });

    const blockedChannel = makeChannel({
      turn: turnOf({ status: 'blocked', reason: 'budget_exceeded', can_resume: true }),
    });
    const blocked = buildManagementChatModel(input({ onControl, channel: blockedChannel }));
    expect(blocked.activity?.[0]).toMatchObject({
      label: `${ru['mgchat.blocked']} · budget_exceeded`,
      tone: 'blocked',
      busy: false,
    });
    expect(blocked.activity?.[0].actions?.[0]).toMatchObject({
      label: ru['mgchat.resume'],
      icon: 'resume',
    });
    blocked.activity?.[0].actions?.[0].onClick();
    expect(onControl).toHaveBeenLastCalledWith(blockedChannel.turn, 'resume');

    const completed = buildManagementChatModel(input({
      channel: makeChannel({ turn: turnOf({ status: 'completed' }) }),
    }));
    expect(completed.activity?.[0].actions).toBeUndefined();
  });

  it('activity: не-владельцу действий хода не достаётся даже при can_resume', () => {
    const running = buildManagementChatModel(input({
      channel: makeChannel({ owner: false, turn: turnOf({ status: 'running' }) }),
    }));
    expect(running.activity?.[0].actions).toBeUndefined();

    const blocked = buildManagementChatModel(input({
      channel: makeChannel({ owner: false, turn: turnOf({ status: 'blocked', can_resume: true }) }),
    }));
    expect(blocked.activity?.[0].actions).toBeUndefined();
  });

  it('technical: токены и стоимость; неизвестная стоимость — тире; без usage поля нет', () => {
    const used = buildManagementChatModel(input({
      channel: makeChannel({ turn: turnOf({ status: 'completed', usage: usageOf() }) }),
    }));
    expect(used.technical).toEqual([
      { label: ru['mgchat.tokens'], value: '12 / 34' },
      { label: ru['mgchat.cost'], value: '0.010000 USD' },
    ]);

    const unknown = buildManagementChatModel(input({
      channel: makeChannel({
        turn: turnOf({
          status: 'completed',
          usage: usageOf({ prompt_tokens: null, completion_tokens: null, cost_amount: null, cost_unknown: true }),
        }),
      }),
    }));
    expect(unknown.technical).toEqual([
      { label: ru['mgchat.tokens'], value: '— / —' },
      { label: ru['mgchat.cost'], value: '—' },
    ]);

    expect(buildManagementChatModel(input()).technical).toBeUndefined();
  });

  it('actionError: человеческий текст ошибки действия и повтор; без ошибки — null', () => {
    const onRetry = vi.fn();
    const failed = buildManagementChatModel(input({ actionError: s.uploadFailed, onRetry }));
    expect(failed.error).toBe(s.uploadFailed);
    failed.onRetry?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(buildManagementChatModel(input()).error).toBeNull();
  });

  it('неактивный канал: композера нет, показывается строка о недоступности записи', () => {
    const inactive = buildManagementChatModel(input({ channel: makeChannel({ active: false }) }));
    expect(inactive.composer).toBeUndefined();
    expect(inactive.footerNotice).toBe('Чат недоступен для записи…');
  });

  it('композер активного канала: поле «Сообщение», maxLength, черновик и pending', () => {
    const onDraftChange = vi.fn();
    const model = buildManagementChatModel(input({ draft: 'черновик', onDraftChange }));
    expect(model.composer).toMatchObject({
      value: 'черновик',
      label: ru['mgchat.message'],
      placeholder: ru['mgchat.message'],
      maxLength: 30000,
      pending: false,
    });
    model.composer?.onChange('новый текст');
    expect(onDraftChange).toHaveBeenCalledWith('новый текст');
  });

  it('hasOlder и загрузка предыдущих сообщений', () => {
    const onLoadOlder = vi.fn();
    const model = buildManagementChatModel(input({ hasOlder: true, loadingOlder: true, onLoadOlder }));
    expect(model.hasOlder).toBe(true);
    expect(model.loadingOlder).toBe(true);
    model.onLoadOlder?.();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(buildManagementChatModel(input()).hasOlder).toBe(false);
  });

  it('участников-чипов нет, заголовок из i18n, empty-состояние: заголовок и описание не дублируются', () => {
    const model = buildManagementChatModel(input());
    expect(model.participants).toEqual([]);
    expect(model.participantsAction).toBeUndefined();
    expect(model.title).toBe(ru['mgchat.title']);
    // Этап UX-CHAT-02 D: раньше описание дублировало заголовок «Начните разговор».
    expect(model.empty).toEqual({ title: s.emptyTitle, description: s.emptyDescription });
    expect(model.empty?.title).not.toBe(model.empty?.description);

    const withMessages = buildManagementChatModel(input({
      messages: [{ id: 'm1', author_name: 'Аня', author_participant_id: 'p1', body: 'привет' }],
    }));
    expect(withMessages.empty).toBeUndefined();
  });
});
