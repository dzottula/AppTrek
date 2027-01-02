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
| `messages` | Лента: `id`, `author`, `body` (Markdown), `createdAt`, `mine`, `system`, `details`, `attachments`. |
| `hasOlder` / `onLoadOlder` | Кнопка «Загрузить предыдущие сообщения» (`loadingOlder` — состояние). |
| `addressees` / `addresseeId` / `onAddresseeChange` | Выбор адресата в композере (коллективный режим). |
| `activity` | Активные/заблокированные ходы над полем ввода: `label`, `reason`, `tone`, `busy`, `actions`. |
| `notices` | Заметки под шапкой (`{ id, text, tone }`, `tone: 'info' \| 'warn'`). |
| `technical` | Технические сведения последнего ответа под «Детали» у композера. |
| `error` | Ошибка действия/ответа (`string \| null`). |
| `loadError` / `onRetry` | Ошибка загрузки истории и повторить. |
| `empty` | Пустое состояние: `{ title?, description }`. |
| `composer` | Поле ввода: `value`, `onChange`, `onSend`, `canSend`, `disabled`, `pending`, `label`, `placeholder`, `sendLabel`, `maxLength`. |
| `composer.secondaryActions` | Дополнительные действия отправки (`ChatComposerAction`: `id`, `label`, `title?`, `onClick`, `disabled?`, `pending?`) — кнопки-подписи слева в нижней панели, рядом с выбором адресата. Клик по ним не отправляет форму и не вызывает `onSend`; Enter и кнопка отправки работают с основным действием как прежде (`secondaryActions: undefined` — ничего не отрисовывается). |
| `composer.attachments` / `composer.onFiles` | Вложения композера (этап UX-CHAT-02 D): черновики `ChatAttachmentDraft` над полем ввода и приёмник новых файлов. Без `onFiles` функции вложений недоступны: кнопки «+» нет, drop/paste не перехватываются. |
| `message.attachments` | Вложения отправленного сообщения (`ChatSentAttachment`: `id`, `filename`, `mime`, `kind`, `sizeBytes`, `url`) — миниатюры изображений и чипы-ссылки документов под текстом. |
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

## Композер (UX-CHAT-02, этап A)

- **Клавиатура**: Enter без модификаторов — отправка; Shift+Enter — перенос строки;
  Ctrl/Meta/Alt+Enter — обычное поведение textarea. Guard-и не отправляют и не
  блокируют ввод: удержание Enter (`event.repeat`) и IME-композиция
  (`isComposing`, `keyCode === 229`) идут обычным путём. Если отправка
  недоступна (`canSend === false`, `disabled`, `pending`) — Enter не обходит
  ограничение (`preventDefault`, `onSend` не вызывается).
- **Пустое сообщение**: одни пробелы/переводы строк не отправляются и новую
  строку не вставляют — защита на уровне компонента (`value.trim()`), независимо
  от `canSend` адаптера. Черновик очищает только адаптер — после успешного
  `await`; при ошибке отправки текст сохраняется (компонент не держит свой draft).
- **Возврат фокуса**: на время `pending` поле остаётся `disabled` (черновик не
  редактируется), но после снятия pending/disabled фокус возвращается в поле
  ввода (`focus({ preventScroll: true })`); работает и в StrictMode.
- **Авто-высота**: поле покоится в одну строку и растёт до 8 строк; дальше —
  внутренняя прокрутка поля. Расчёт — чистая функция `composerHeightMetrics`
  (границы покрыты юнит-тестом), метрики берутся из `getComputedStyle`, поэтому
  компактный режим (другой `line-height`) учитывается без хардкода пикселей.
  CSS не задаёт `min/max-height`: высотой управляет JS, скроллбар не мигает при
  замере (`overflow-y: hidden` → `auto` только при переполнении).
- **Микрофон-заглушка**: в нижней панели справа, непосредственно перед кнопкой
  отправки; неактивна, подпись «Голосовой ввод — в разработке» /
  "Voice input — coming soon" (`chatText.ts`). Запись не запускается и
  разрешения не запрашиваются (никаких `getUserMedia`/`MediaRecorder`).

## Вложения (UX-CHAT-02, этап D)

- **Контракт**: `ChatAttachmentDraft` — черновик в композере (`id` — локальный
  ключ строки, `filename`, `mime`, `sizeBytes`, `kind: 'image' | 'text'`,
  `status: 'uploading' | 'ready' | 'error'`, `previewUrl`, `error`, `retry?`,
  `onRemove`); `ChatSentAttachment` — вложение отправленного сообщения
  (`url` — готовая ссылка на содержимое). Оба типа аддитивны: чат без них
  выглядит и ведёт себя как прежде.
- **Кнопка «+»** — первый элемент `.apptrek-chat__composer-tools` (левее выбора
  адресата), видна **только** при переданном `composer.onFiles`; открывает
  скрытый `input[type=file][multiple]` (визуально спрятан, но не
  `display: none`). `accept` фильтрует подборщик: png/jpeg/webp, txt/md/csv/json.
- **Drag&drop** на корень чата: `dragenter`/`dragover` с файлами
  (`dataTransfer.types` содержит `Files`) показывают оверлей
  `chat-drop-overlay` («Отпустите файлы, чтобы прикрепить»), `drop` отдаёт
  файлы в `onFiles`; вложенные элементы переживаются счётчиком глубины.
  Только при наличии `onFiles` и доступном вводе (`composer.disabled` снимает).
- **Вставка из буфера**: `paste` с изображениями в `clipboardData.files`
  перехватывается и уходит в `onFiles` (только картинки); обычная вставка
  текста работает как раньше.
- **Состояния черновика**: `uploading` — приглушение, спиннер,
  `aria-busy="true"`; `ready` — обычный вид; `error` — рамка `--danger`, текст
  ошибки у чипа и в `title`, кнопка «Повторить загрузку» при заданном `retry`.
  Удаление — кнопка с `aria-label` «Удалить вложение» (`chat-attachment-remove`).
- **Отправка**: сообщение может состоять только из готовых (`ready`) вложений —
  защита пустого сообщения на уровне компонента пропускает пустой текст, если
  есть `ready`-вложение; наличие черновиков в `uploading`/`error` остаётся на
  стороне адаптера (например, `canSend` в стратегическом чате).
- **Лента**: `message.attachments` рисуется под текстом. Изображения —
  миниатюры ≤ 240×180 с `loading="lazy"`, ссылка «Открыть вложение»
  (`target="_blank"`, `rel="noreferrer"`); документы — чип-ссылка «Скачать
  вложение» с иконкой, именем (ellipsis) и размером (`formatBytes`, например
  `12,4 КБ`) и `download`-семантикой.
- **Чат без `onFiles`** (например, управленческий чат на этапе D): кнопки «+»
  нет, drop/paste не перехватываются, строки вложений композера нет; вложения
  в ленте сообщений показываются как обычно.
- **Маппинг ошибок** — чистая функция общей логики вложений
  `chatErrorText(s, reason_code, fallback)` (`chatAttachments.ts`; этап E2,
  из `strategyChatModel.ts` остался реэкспорт):
  `attachment_unsupported_type → s.unsupportedType`,
  `attachment_too_large → s.fileTooLarge`, `attachment_limit → s.attachmentLimit`,
  `attachment_invalid`/`attachment_conflict`/`upload_failed → s.uploadFailed`,
  `vision_unsupported → s.visionUnsupported`, иначе — запасной текст.
- **Общий стейт вложений (этап E2)** — React-хук `useChatAttachments`
  (`useChatAttachments.ts`, реэкспорт из `index.ts`): черновики, загрузка с
  повтором, удаление, очистка, клиентская валидация (`validateAttachmentFile`)
  и производные флаги (`readyIds`, `uploading`, `failed`, `images`, `longText`).
  Адаптер отдаёт в композер `attachments: drafts` и `onFiles: addFiles`, при
  отправке берёт `readyIds`, после успеха вызывает `clear()`. Лимиты и тексты
  подсказок — там же (`chatAttachments.ts`, `chatText.ts`): у кнопки «+»
  `title=attachHint`, под строкой вложений строка `chat-attach-hints`
  (`imagesCurrentOnlyHint`/`longTextHint`), у миниатюр изображений в ленте
  `title=imagesCurrentOnlyHint`.

## Примеры использования

- Стратегический чат: `frontend/src/components/StrategyChat.tsx` + `strategyChatModel.ts`.
- Управленческий чат «Плана работ»: `frontend/src/components/ManagementChat.tsx`
  + `managementChatModel.ts` (этап E2).
- Стенд UI Kit: `frontend/src/ui-kit/demo/DemoChat.tsx` (маршрут `/ui-kit/chat`, dev-only).
