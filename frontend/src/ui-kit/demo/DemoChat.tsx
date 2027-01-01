import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AppTrekChat,
  type ChatAddressee,
  type ChatAttachmentDraft,
  type ChatDetail,
  type ChatMessageItem,
  type ChatModel,
  type ChatParticipant,
} from '../../shared/chat';

/* ---------- Статические демо-данные (сетевых вызовов нет) ---------- */

const OWNER = { id: 'owner', name: 'Дмитрий Орлов', kind: 'human' as const };

const DASHA = {
  id: 'dasha',
  name: 'Даша',
  role: 'Системный секретарь',
  portrait: '/portraits/dasha.webp',
  kind: 'colleague' as const,
};

const MAKS = {
  id: 'maks',
  name: 'Макс Соколов',
  role: 'Ведущий инженер',
  portrait: '/portraits/p01.webp',
  kind: 'colleague' as const,
};

const NIKA = {
  id: 'nika',
  name: 'Ника Орлова',
  role: 'Аналитик',
  portrait: '/portraits/p03.webp',
  kind: 'colleague' as const,
};

const COLLECTIVE_PARTICIPANTS: ChatParticipant[] = [
  { id: 'dasha', name: 'Даша', role: 'Системный секретарь', portrait: '/portraits/dasha.webp' },
  { id: 'maks', name: 'Макс Соколов', role: 'Ведущий инженер', portrait: '/portraits/p01.webp' },
  {
    id: 'nika',
    name: 'Ника Орлова',
    role: 'Аналитик',
    portrait: '/portraits/p03.webp',
    available: false,
    reason: 'Нет связи с моделью',
  },
];

const ADDRESSEES: ChatAddressee[] = [
  { id: 'all', label: 'Всем участникам', available: true },
  { id: 'dasha', label: 'Системный секретарь · Даша', available: true },
  { id: 'maks', label: 'Ведущий инженер · Макс Соколов', available: true },
  {
    id: 'nika',
    label: 'Аналитик · Ника Орлова',
    available: false,
    reason: 'Нет связи с моделью',
  },
];

const MAKS_REPLY = [
  '## План миграции биллинга',
  '',
  'Собрал предложение по этапам — коротко ниже.',
  '',
  '- Перенос начислений на новый движок',
  '- Пересчёт ретро-периодов по сверке',
  '- Переключение оплат и уведомлений',
  '',
  '| Этап | Срок | Ответственный |',
  '| --- | --- | --- |',
  '| Движок | 14.01 | Макс Соколов |',
  '| Ретро | 21.01 | Ника Орлова |',
  '| Оплаты | 28.01 | Даша |',
  '',
  'Пример запроса сверки:',
  '',
  '```sql',
  'SELECT account_id, SUM(amount) FROM charges GROUP BY account_id;',
  '```',
  '',
  'Подробности в [документация](https://example.org).',
].join('\n');

const MAKS_FOLLOWUP =
  'Если этап «Ретро» начинаем раньше, перестрою сроки оплат и уведомлений под новую дату.';

const NIKA_REPLY =
  'Проверила расхождения по ретро-периодам — критичных нет, остались три спорных аккаунта.';

const NIKA_DETAILS: ChatDetail[] = [
  { label: 'Токены', value: '420 / 1180' },
  { label: 'Стоимость', value: '0.01 USD' },
  { label: 'Статус', value: 'Ответ получен' },
];

const COLLECTIVE_MESSAGES: ChatMessageItem[] = [
  {
    id: 'c1',
    author: OWNER,
    body: 'Начинаем миграцию начислений. Какие темы ставим первыми?',
    createdAt: '2026-12-28T18:05:00Z',
    mine: true,
  },
  {
    id: 'c2',
    author: MAKS,
    body: MAKS_REPLY,
    createdAt: '2026-12-29T10:24:00Z',
  },
  {
    id: 'c3',
    author: MAKS,
    body: MAKS_FOLLOWUP,
    createdAt: '2026-12-29T10:25:00Z',
  },
  {
    id: 'c4',
    body: 'Макс присоединился к обсуждению',
    createdAt: '2026-12-29T10:26:00Z',
    system: true,
  },
  {
    id: 'c5',
    author: OWNER,
    body: 'Спасибо. Ника, посмотри, пожалуйста, расхождения по ретро-периодам.',
    createdAt: '2026-12-29T10:32:00Z',
    mine: true,
  },
  {
    id: 'c6',
    author: NIKA,
    body: NIKA_REPLY,
    createdAt: '2026-12-29T10:34:00Z',
    details: NIKA_DETAILS,
  },
];

const PERSONAL_PARTICIPANTS: ChatParticipant[] = [
  { id: 'dasha', name: 'Даша', role: 'Системный секретарь', portrait: '/portraits/dasha.webp' },
];

const PERSONAL_MESSAGES: ChatMessageItem[] = [
  {
    id: 'p1',
    author: OWNER,
    body: 'Привет, Даша! Собери, пожалуйста, повестку на завтра.',
    createdAt: '2026-12-29T09:10:00Z',
    mine: true,
  },
  {
    id: 'p2',
    author: DASHA,
    body: [
      'Готово. Повестка на завтра:',
      '',
      '- Итоги миграции начислений',
      '- Статус ретро-периодов',
      '- Релиз оплат',
    ].join('\n'),
    createdAt: '2026-12-29T09:11:00Z',
  },
  {
    id: 'p3',
    author: OWNER,
    body: 'Добавь, пожалуйста, пункт про бюджет тестовой среды.',
    createdAt: '2026-12-29T09:15:00Z',
    mine: true,
  },
  {
    id: 'p4',
    author: DASHA,
    body: ['Добавила. Повестка обновлена: 4 пункта, встреча завтра в 11:00.'].join('\n'),
    createdAt: '2026-12-29T09:16:00Z',
  },
];

/* ---------- Вложения (UX-CHAT-02 этап D): черновики и лента ---------- */

const ATTACH_MESSAGE: ChatMessageItem = {
  id: 'att-m1',
  author: OWNER,
  body: 'Прикладываю схему и выгрузку логов по инциденту.',
  createdAt: '2026-12-29T11:02:00Z',
  mine: true,
  attachments: [
    // Демо без сети: картинка ведёт на статический ассет, документ — на
    // содержательный путь вложений, чтобы проверить ссылки и размеры.
    {
      id: 'demo-att-1',
      filename: 'architecture.png',
      mime: 'image/png',
      kind: 'image',
      sizeBytes: 148 * 1024,
      url: '/portraits/p01.webp',
    },
    {
      id: 'demo-att-2',
      filename: 'incident-logs.csv',
      mime: 'text/csv',
      kind: 'text',
      sizeBytes: 12700,
      url: '/api/v1/attachments/demo-att-2/content',
    },
  ],
};

const ATTACH_DRAFTS: ChatAttachmentDraft[] = [
  {
    id: 'demo-d1',
    filename: 'mockups.png',
    mime: 'image/png',
    sizeBytes: 214 * 1024,
    kind: 'image',
    status: 'ready',
    previewUrl: '/portraits/p03.webp',
    error: null,
    onRemove: () => {},
  },
  {
    id: 'demo-d2',
    filename: 'requirements.md',
    mime: 'text/markdown',
    sizeBytes: 12700,
    kind: 'text',
    status: 'uploading',
    previewUrl: null,
    error: null,
    onRemove: () => {},
  },
  {
    id: 'demo-d3',
    filename: 'dump.exe',
    mime: 'application/octet-stream',
    sizeBytes: 42 * 1024 * 1024,
    kind: 'text',
    status: 'error',
    previewUrl: null,
    error: 'Неподдерживаемый формат файла',
    onRemove: () => {},
  },
];

/* ---------- Экран ---------- */

export function DemoChat() {
  const navigate = useNavigate();
  const [collectiveMessages, setCollectiveMessages] =
    useState<ChatMessageItem[]>(COLLECTIVE_MESSAGES);
  const [collectiveDraft, setCollectiveDraft] = useState('');
  const [addresseeId, setAddresseeId] = useState('all');
  const [personalMessages, setPersonalMessages] = useState<ChatMessageItem[]>(PERSONAL_MESSAGES);
  const [personalDraft, setPersonalDraft] = useState('');
  const [compactMessages, setCompactMessages] = useState<ChatMessageItem[]>(PERSONAL_MESSAGES);
  const [compactDraft, setCompactDraft] = useState('');
  const [attachMessages, setAttachMessages] = useState<ChatMessageItem[]>([ATTACH_MESSAGE]);
  const [attachDraft, setAttachDraft] = useState('');
  const [attachDrafts, setAttachDrafts] = useState<ChatAttachmentDraft[]>(ATTACH_DRAFTS);

  const appendMine = (
    setter: React.Dispatch<React.SetStateAction<ChatMessageItem[]>>,
    body: string,
  ) => {
    setter((prev) => [
      ...prev,
      {
        id: `demo-${prev.length + 1}`,
        author: OWNER,
        body,
        createdAt: new Date().toISOString(),
        mine: true,
      },
    ]);
  };

  const collectiveModel = useMemo<ChatModel>(
    () => ({
      title: 'Стратегическая сессия · демо',
      participants: COLLECTIVE_PARTICIPANTS,
      participantsAction: { label: 'Команда', onClick: () => navigate('/ui-kit/team') },
      messages: collectiveMessages,
      addressees: ADDRESSEES,
      addresseeId,
      onAddresseeChange: setAddresseeId,
      composer: {
        value: collectiveDraft,
        onChange: setCollectiveDraft,
        onSend: () => {
          const text = collectiveDraft.trim();
          if (!text) return;
          appendMine(setCollectiveMessages, text);
          setCollectiveDraft('');
        },
        canSend: Boolean(collectiveDraft.trim()),
      },
    }),
    [collectiveMessages, collectiveDraft, addresseeId, navigate],
  );

  const personalModel = useMemo<ChatModel>(
    () => ({
      title: 'Даша',
      participants: PERSONAL_PARTICIPANTS,
      messages: personalMessages,
      composer: {
        value: personalDraft,
        onChange: setPersonalDraft,
        onSend: () => {
          const text = personalDraft.trim();
          if (!text) return;
          appendMine(setPersonalMessages, text);
          setPersonalDraft('');
        },
        canSend: Boolean(personalDraft.trim()),
      },
    }),
    [personalMessages, personalDraft],
  );

  const compactModel = useMemo<ChatModel>(
    () => ({
      title: 'Даша',
      participants: PERSONAL_PARTICIPANTS,
      messages: compactMessages,
      composer: {
        value: compactDraft,
        onChange: setCompactDraft,
        onSend: () => {
          const text = compactDraft.trim();
          if (!text) return;
          appendMine(setCompactMessages, text);
          setCompactDraft('');
        },
        canSend: Boolean(compactDraft.trim()),
      },
    }),
    [compactMessages, compactDraft],
  );

  const attachModel = useMemo<ChatModel>(
    () => ({
      title: 'Вложения · демо',
      participants: PERSONAL_PARTICIPANTS,
      messages: attachMessages,
      composer: {
        value: attachDraft,
        onChange: setAttachDraft,
        onSend: () => {
          const text = attachDraft.trim();
          if (!text) return;
          appendMine(setAttachMessages, text);
          setAttachDraft('');
        },
        canSend: Boolean(attachDraft.trim()),
        attachments: attachDrafts,
        // Демо без сети: любой выбранный/перетащенный файл становится ready;
        // превью у изображений — статический ассет-заглушка.
        onFiles: (files) => {
          setAttachDrafts((prev) => [
            ...prev,
            ...files.map((file, index) => {
              const id = `demo-file-${prev.length + index}`;
              const image = file.type.startsWith('image/');
              return {
                id,
                filename: file.name,
                mime: file.type,
                sizeBytes: file.size,
                kind: image ? ('image' as const) : ('text' as const),
                status: 'ready' as const,
                previewUrl: image ? '/portraits/p01.webp' : null,
                error: null,
                onRemove: () =>
                  setAttachDrafts((current) => current.filter((draft) => draft.id !== id)),
              };
            }),
          ]);
        },
      },
    }),
    [attachMessages, attachDraft, attachDrafts],
  );

  const emptyModel = useMemo<ChatModel>(
    () => ({
      title: 'Даша',
      participants: PERSONAL_PARTICIPANTS,
      messages: [],
      empty: { title: 'Начните разговор', description: 'Задайте вопрос или опишите задачу.' },
    }),
    [],
  );

  const generatingModel = useMemo<ChatModel>(
    () => ({
      title: 'Даша',
      participants: PERSONAL_PARTICIPANTS,
      messages: [],
      activity: [{ id: 'a1', label: 'Макс Соколов · Готовит ответ', busy: true }],
      technical: [
        { label: 'Токены', value: '420 / 1180' },
        { label: 'Стоимость', value: '0.01 USD' },
      ],
    }),
    [],
  );

  const errorModel = useMemo<ChatModel>(
    () => ({
      title: 'Даша',
      participants: PERSONAL_PARTICIPANTS,
      messages: [],
      error: 'Модель недоступна или вернула ошибку',
      activity: [
        {
          id: 'a2',
          label: 'Ведущий инженер · Ответ недоступен',
          reason: 'Модель недоступна',
          tone: 'blocked',
          actions: [
            { id: 'resume', label: 'Возобновить ход', icon: 'resume', onClick: () => {} },
          ],
        },
      ],
    }),
    [],
  );

  return (
    <div className="ds-chat-demo">
      <div>
        <h1>Чат AppTrekChat</h1>
        <p className="ds-chat-demo__hint">
          Универсальный компонент: коллективный, персональный и компактный режимы. Демо-данные,
          сетевых вызовов нет.
        </p>
      </div>

      <section className="ds-chat-demo__section">
        <h2 className="ds-chat-demo__title">Коллективный режим</h2>
        <div className="ds-chat-demo__frame">
          <AppTrekChat
            model={collectiveModel}
            testId="demo-chat-collective"
            ariaLabel="Коллективный чат (демо)"
          />
        </div>
      </section>

      <section className="ds-chat-demo__section">
        <h2 className="ds-chat-demo__title">Персональный режим</h2>
        <div className="ds-chat-demo__frame ds-chat-demo__frame--personal">
          <AppTrekChat
            model={personalModel}
            mode="full"
            testId="demo-chat-personal"
            ariaLabel="Персональный чат (демо)"
          />
        </div>
      </section>

      <section className="ds-chat-demo__section">
        <h2 className="ds-chat-demo__title">Компактный режим</h2>
        <div className="ds-chat-demo__frame ds-chat-demo__frame--compact">
          <AppTrekChat
            model={compactModel}
            mode="compact"
            testId="demo-chat-compact"
            ariaLabel="Компактный чат (демо)"
          />
        </div>
      </section>

      <section className="ds-chat-demo__section">
        <h2 className="ds-chat-demo__title">Вложения</h2>
        <p className="ds-chat-demo__hint">
          Черновики в статусах ready / uploading / error, кнопка «+», drop и вставка из буфера.
          Сообщение в ленте содержит изображение и документ. Демо-данные, сетевых вызовов нет.
        </p>
        <div className="ds-chat-demo__frame">
          <AppTrekChat
            model={attachModel}
            testId="demo-chat-attachments"
            ariaLabel="Чат с вложениями (демо)"
          />
        </div>
        <div className="ds-chat-demo__frame ds-chat-demo__frame--compact">
          <AppTrekChat
            model={attachModel}
            mode="compact"
            testId="demo-chat-attachments-compact"
            ariaLabel="Чат с вложениями, компактный (демо)"
          />
        </div>
      </section>

      <section className="ds-chat-demo__section">
        <h2 className="ds-chat-demo__title">Состояния</h2>
        <div className="ds-chat-demo__states">
          <div className="ds-chat-demo__state">
            <h3 className="ds-chat-demo__state-title">Пустая история</h3>
            <div className="ds-chat-demo__frame">
              <AppTrekChat
                model={emptyModel}
                mode="compact"
                testId="demo-chat-empty"
                ariaLabel="Пустая история (демо)"
              />
            </div>
          </div>
          <div className="ds-chat-demo__state">
            <h3 className="ds-chat-demo__state-title">Генерация ответа</h3>
            <div className="ds-chat-demo__frame">
              <AppTrekChat
                model={generatingModel}
                mode="compact"
                testId="demo-chat-generating"
                ariaLabel="Генерация ответа (демо)"
              />
            </div>
          </div>
          <div className="ds-chat-demo__state">
            <h3 className="ds-chat-demo__state-title">Ошибка и недоступность</h3>
            <div className="ds-chat-demo__frame">
              <AppTrekChat
                model={errorModel}
                mode="compact"
                testId="demo-chat-error"
                ariaLabel="Ошибка и недоступность (демо)"
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
