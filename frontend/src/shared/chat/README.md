# AppTrekChat — универсальный чат AppTrek

## Правило проекта

Новые чаты AppTrek и любая переработка существующих строятся на этом компоненте: раздел
подключает `AppTrekChat` через тонкий адаптер `ChatModel`, предметная логика остаётся в
адаптере, а не в общем компоненте. Самостоятельная реализация интерфейса чата допускается
только при обоснованной необходимости, когда общий компонент объективно не покрывает
требование; причина указывается в описании изменения. Массовая миграция остальных чатов
(управленческий чат, панель Даши, обсуждения задач) выполняется отдельными задачами.

## Назначение и архитектура

`AppTrekChat` — только **представление**. Он не знает ни о стратегии, ни о Даше, ни о
задачах: ни `api/client`, ни `useAuth`, ни `react-router-dom` внутри нет. Всё предметное
приходит через модель `ChatModel`.

Раздел (стратегическая сессия, управленческий чат, Даша, задачи…) остаётся владельцем
данных: сетевые вызовы, поллинг, идемпотентность, пагинация, хранение и права. Раздел
собирает `ChatModel` через свой тонкий адаптер и рендерит один `<AppTrekChat model={…} />`.

## Режимы

- **Персональный** — `participants.length === 1`, `addressees` не заданы (чат с Дашей).
- **Коллективный** — участников больше одного и/или заданы `addressees` (стратегия, обсуждение).
- **Компактный** — `mode="compact"` (боковые панели, карточки, сворачивается шапка и отступы).
- **Полноразмерный** — `mode="full"` (вкладка проекта, на всю рабочую область).
- **Полноэкранный** — состояние `fullscreen` внутри `full`: оверлей на вьюпорт, кнопка в
  шапке, выход по Escape.
- **Страница-чат** — `html.apptrek-chat-page` на корне страницы: вкладка занимает всю высоту,
  прокручивается только история (класс ставит страница-хозяин, например `ProjectStrategy`).

## Контракт `ChatModel`

| Поле | Назначение |
|---|---|
| `title` | Заголовок чата; в полноэкранном режиме виден всегда. |
| `participants` | Участники шапки: `id`, `name`, `role`, `portrait`, `available`, `reason`, `missing`, `assign`. |
| `participantsAction` | Действие шапки (`{ label, onClick }`), например «Команда проекта». |
| `messages` | Лента: `id`, `author`, `body` (Markdown), `createdAt`, `mine`, `system`, `details`. |
| `hasOlder` / `onLoadOlder` | Кнопка «Загрузить предыдущие сообщения» (`loadingOlder` — состояние). |
| `addressees` / `addresseeId` / `onAddresseeChange` | Выбор адресата в композере (коллективный режим). |
| `activity` | Активные/заблокированные ходы над полем ввода: `label`, `reason`, `tone`, `busy`, `actions`. |
| `notices` | Заметки под шапкой (`{ id, text, tone }`, `tone: 'info' \| 'warn'`). |
| `technical` | Технические сведения последнего ответа под «Детали» у композера. |
| `error` | Ошибка действия/ответа (`string \| null`). |
| `loadError` / `onRetry` | Ошибка загрузки истории и повторить. |
| `empty` | Пустое состояние: `{ title?, description }`. |
| `composer` | Поле ввода: `value`, `onChange`, `onSend`, `canSend`, `disabled`, `pending`, `label`, `placeholder`, `sendLabel`, `maxLength`. |
| `footerNotice` | Одна строка под лентой, когда ввода нет (не владелец, архив). |
| `messageActions` | Действия сообщения: `{ id, label, icon?, onSelect }`. |

## Минимальный адаптер

```tsx
import { useMemo, useState } from 'react';
import { AppTrekChat, type ChatModel } from '../shared/chat';

export function MyChat({ messages }: { messages: ChatModel['messages'] }) {
  const [draft, setDraft] = useState('');
  const model = useMemo<ChatModel>(() => ({
    title: 'Чат раздела',
    participants: [{ id: 'dasha', name: 'Даша', role: 'Системный секретарь', portrait: '/portraits/dasha.webp' }],
    messages,
    composer: {
      value: draft, onChange: setDraft,
      onSend: () => setDraft(''), canSend: Boolean(draft.trim()),
    },
  }), [messages, draft]);
  return <AppTrekChat model={model} ariaLabel="Чат раздела" />;
}
```

## Расширения без копирования

- `messageActions` — действия сообщения (например «Сохранить как идею»).
- `participantsAction` — действие в шапке участников.
- `notices` — заметки (`info`/`warn`) под шапкой.
- `technical` — технические пары под «Детали» у поля ввода.
- `details` у сообщения — пары «подпись — значение» под «Детали» самого сообщения.

## Чего в компоненте нет

- Сетевых вызовов и хранения — это зона раздела.
- Zustand/контекста раздела, знаний о ролях и сущностях.
- Строк интерфейса в `i18n` — свой словарь `chatText.ts` (`ru`/`en`).
- Своей палитры: стили `chat.css`, токены дизайн-системы 2.0 (корень несёт класс `ds`).

## Доступность и клавиатура

- Enter — отправить, Shift+Enter — перенос строки; IME-guard (не отправлять при композиции).
- Escape закрывает меню адресата и выходит из полноэкранного режима.
- Focus trap в полноэкранном режиме (`useModal`), возврат фокуса при выходе.
- `aria-label` у кнопок и полей, `role="region"` (или `dialog` в полноэкранном), `<details>` — технические сведения.

## Примеры использования

- Стратегический чат: `frontend/src/components/StrategyChat.tsx` + `strategyChatModel.ts`.
- Стенд UI Kit: `frontend/src/ui-kit/demo/DemoChat.tsx` (маршрут `/ui-kit/chat`, dev-only).
