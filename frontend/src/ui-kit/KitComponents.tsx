import { useState, type ReactNode } from 'react';
import {
  Alert,
  Avatar,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Dialog,
  Drawer,
  EmptyState,
  ErrorState,
  FilterChip,
  HelpHint,
  IconButton,
  Input,
  LinkButton,
  LinkTabs,
  LoadingState,
  Markdown,
  Menu,
  Metric,
  NavItem,
  NavSection,
  SearchInput,
  Select,
  SettingsActionBar,
  StatusBadge,
  StatusIndicator,
  Switch,
  Tabs,
  Tag,
  Textarea,
  Tooltip,
  useToast,
  type DataTableColumn,
  type SelectOption,
} from '../shared/ds';
import {
  IconArrowDown,
  IconArrowUp,
  IconBell,
  IconCheck,
  IconClock,
  IconClose,
  IconCopy,
  IconEdit,
  IconExternal,
  IconFilter,
  IconInfo,
  IconLock,
  IconMore,
  IconOverview,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconStar,
  IconStop,
  IconTasks,
  IconTeam,
  IconTheme,
  IconTrash,
  IconUser,
  IconWarning,
} from '../shared/ui/icons';
import {
  DEMO_TASKS,
  TASK_PRIORITY_META,
  TASK_STATUS_META,
  colleagueById,
  type DemoTask,
} from './demo/demoData';

const SECTIONS: Array<[string, string]> = [
  ['palette', 'Палитра и типографика'],
  ['buttons', 'Кнопки и иконки'],
  ['fields', 'Поля и элементы управления'],
  ['avatars', 'Аватары'],
  ['cards', 'Карточки и таблицы'],
  ['nav', 'Навигационные элементы'],
  ['statuses', 'Статусы и уведомления'],
  ['dialogs', 'Диалоговые окна'],
  ['states', 'Состояния'],
  ['extended', 'Расширение библиотеки'],
];

const COLOR_TOKENS: Array<{ token: string; role: string }> = [
  { token: '--bg', role: 'фон страницы' },
  { token: '--surface', role: 'карточки и панели' },
  { token: '--surface-2', role: 'вторичная поверхность, ховер' },
  { token: '--side', role: 'сайдбар и шапка' },
  { token: '--sel', role: 'выделение активных элементов' },
  { token: '--line', role: 'рамки и разделители' },
  { token: '--line-strong', role: 'рамки полей и контролов' },
  { token: '--field', role: 'фон полей ввода' },
  { token: '--accent', role: 'брендовый акцент, основные действия' },
  { token: '--accent-soft', role: 'мягкая подложка акцента' },
  { token: '--ink', role: 'основной текст' },
  { token: '--muted', role: 'вторичный текст' },
  { token: '--on-accent', role: 'текст на акцентной заливке' },
  { token: '--green', role: 'успех' },
  { token: '--warn', role: 'предупреждение' },
  { token: '--danger', role: 'опасность, деструктивные действия' },
  { token: '--info', role: 'информация' },
  { token: '--focus', role: 'фокус с клавиатуры' },
  { token: '--disabled', role: 'недоступные элементы' },
];

const TYPE_SCALE: Array<{ token: string; px: number; role: string }> = [
  { token: '--text-2xs', px: 11, role: 'микрометка, badge/tag' },
  { token: '--text-xs', px: 12, role: 'мета, hint, ячейки таблиц' },
  { token: '--text-sm', px: 13, role: 'контролы, body списков' },
  { token: '--text-base', px: 14, role: 'body, подписи полей' },
  { token: '--text-md', px: 15, role: 'заголовок карточки' },
  { token: '--text-lg', px: 18, role: 'заголовок секции' },
  { token: '--text-xl', px: 20, role: 'заголовок диалога' },
  { token: '--text-2xl', px: 28, role: 'заголовок страницы' },
];

const WEIGHTS: Array<{ weight: number; role: string }> = [
  { weight: 400, role: 'обычный текст' },
  { weight: 500, role: 'подписи, контролы' },
  { weight: 600, role: 'заголовки карточек, кнопки' },
  { weight: 700, role: 'цифры метрик, заголовок страницы' },
];

const SPACING_SCALE: Array<{ token: string; px: number }> = [
  { token: '--sp-1', px: 2 },
  { token: '--sp-2', px: 4 },
  { token: '--sp-3', px: 6 },
  { token: '--sp-4', px: 8 },
  { token: '--sp-5', px: 10 },
  { token: '--sp-6', px: 12 },
  { token: '--sp-7', px: 14 },
  { token: '--sp-8', px: 16 },
  { token: '--sp-9', px: 18 },
  { token: '--sp-10', px: 20 },
  { token: '--sp-11', px: 24 },
  { token: '--sp-12', px: 28 },
  { token: '--sp-13', px: 32 },
];

const RADII: Array<{ token: string; label: string }> = [
  { token: '--radius-xs', label: '6px' },
  { token: '--radius-sm', label: '8px' },
  { token: '--radius-md', label: '10px' },
  { token: '--radius-lg', label: '12px' },
  { token: '--radius-pill', label: '999px' },
];

const ICON_CATALOG: Array<{ name: string; icon: ReactNode }> = [
  { name: 'IconOverview', icon: <IconOverview size={18} /> },
  { name: 'IconTasks', icon: <IconTasks size={18} /> },
  { name: 'IconTeam', icon: <IconTeam size={18} /> },
  { name: 'IconSettings', icon: <IconSettings size={18} /> },
  { name: 'IconSearch', icon: <IconSearch size={18} /> },
  { name: 'IconPlus', icon: <IconPlus size={18} /> },
  { name: 'IconClose', icon: <IconClose size={18} /> },
  { name: 'IconTheme', icon: <IconTheme size={18} /> },
  { name: 'IconCheck', icon: <IconCheck size={18} /> },
  { name: 'IconInfo', icon: <IconInfo size={18} /> },
  { name: 'IconWarning', icon: <IconWarning size={18} /> },
  { name: 'IconLock', icon: <IconLock size={18} /> },
  { name: 'IconStar', icon: <IconStar size={18} /> },
  { name: 'IconFilter', icon: <IconFilter size={18} /> },
  { name: 'IconMore', icon: <IconMore size={18} /> },
  { name: 'IconCopy', icon: <IconCopy size={18} /> },
  { name: 'IconEdit', icon: <IconEdit size={18} /> },
  { name: 'IconTrash', icon: <IconTrash size={18} /> },
  { name: 'IconClock', icon: <IconClock size={18} /> },
  { name: 'IconPlay', icon: <IconPlay size={18} /> },
  { name: 'IconRefresh', icon: <IconRefresh size={18} /> },
  { name: 'IconArrowUp', icon: <IconArrowUp size={18} /> },
  { name: 'IconArrowDown', icon: <IconArrowDown size={18} /> },
  { name: 'IconUser', icon: <IconUser size={18} /> },
  { name: 'IconExternal', icon: <IconExternal size={18} /> },
  { name: 'IconBell', icon: <IconBell size={18} /> },
];

const STATUS_OPTIONS: SelectOption[] = [
  { value: 'all', label: 'Все статусы' },
  { value: 'in_progress', label: 'В работе' },
  { value: 'review', label: 'На проверке' },
  { value: 'done', label: 'Готово' },
  { value: 'waiting', label: 'Ожидает' },
];

function PendingButtonDemo() {
  const [pending, setPending] = useState(false);

  return (
    <Button
      pending={pending}
      onClick={() => {
        setPending(true);
        setTimeout(() => setPending(false), 2000);
      }}
    >
      Запустить процесс
    </Button>
  );
}

function FieldsDemo() {
  const [projectName, setProjectName] = useState('Портал операций');
  const [status, setStatus] = useState('all');
  const [description, setDescription] = useState('Синтетическое описание для примера.');
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState(true);
  const [switchOn, setSwitchOn] = useState(false);

  return (
    <div className="kit-fields-grid">
      <Input
        label="Название проекта"
        value={projectName}
        onChange={(event) => setProjectName(event.target.value)}
      />
      <Input label="С подсказкой" defaultValue="Значение" hint="Подсказка помогает заполнить поле" />
      <Input label="С ошибкой" defaultValue="не адрес" error="Укажите корректный адрес" />
      <Input label="Недоступное поле" defaultValue="Значение" disabled />
      <Input label="Обязательное поле" required placeholder="Заполните обязательно" />
      <Select
        label="Статус задачи"
        options={STATUS_OPTIONS}
        value={status}
        onChange={(event) => setStatus(event.target.value)}
      />
      <Textarea
        label="Описание"
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        hint="До 500 символов"
      />
      <div className="ds-field">
        <span className="ds-field-label">Поиск с очисткой</span>
        <SearchInput
          ariaLabel="Демо-поиск"
          value={search}
          onChange={setSearch}
          placeholder="Введите текст…"
        />
      </div>
      <Checkbox
        label="Почтовые уведомления"
        description="Раз в сутки"
        checked={checked}
        onChange={setChecked}
      />
      <Checkbox label="Выключенный чекбокс" checked={false} onChange={() => undefined} />
      <Switch label="Автопроверка задач" checked={switchOn} onChange={setSwitchOn} />
      <Switch label="Выключенный переключатель" checked={false} onChange={() => undefined} />
    </div>
  );
}

function TabsDemo() {
  const [pillsTab, setPillsTab] = useState('list');
  const [underlineTab, setUnderlineTab] = useState('details');
  const pillsItems = [
    { id: 'list', label: 'Список' },
    { id: 'table', label: 'Таблица' },
    { id: 'archive', label: 'Архив' },
  ];
  const underlineItems = [
    { id: 'details', label: 'Детали' },
    { id: 'discussion', label: 'Обсуждение' },
    { id: 'history', label: 'История' },
  ];

  return (
    <div className="ds-kit-stack">
      <Tabs
        items={pillsItems}
        value={pillsTab}
        onChange={setPillsTab}
        variant="pills"
        ariaLabel="Вкладки-пилюли"
      >
        <p className="ds-kit-note">Содержимое вкладки «{pillsItems.find((item) => item.id === pillsTab)?.label}» — заглушка.</p>
      </Tabs>
      <Tabs
        items={underlineItems}
        value={underlineTab}
        onChange={setUnderlineTab}
        variant="underline"
        ariaLabel="Вкладки с подчёркиванием"
      >
        <p className="ds-kit-note">Содержимое вкладки «{underlineItems.find((item) => item.id === underlineTab)?.label}» — заглушка.</p>
      </Tabs>
    </div>
  );
}

function ToastButtonsDemo() {
  const { toast } = useToast();

  return (
    <div className="ds-kit-row">
      <Button
        onClick={() => toast({ tone: 'success', message: 'Задача сохранена (демо)' })}
      >
        Success
      </Button>
      <Button
        onClick={() => toast({ tone: 'info', message: 'Открыта задача AT-101 (демо)' })}
      >
        Info
      </Button>
      <Button
        onClick={() => toast({ tone: 'warning', message: 'Бюджет почти исчерпан (демо)' })}
      >
        Warning
      </Button>
      <Button
        onClick={() => toast({ tone: 'error', message: 'Не удалось сохранить (демо)' })}
      >
        Error
      </Button>
      <Button
        onClick={() => toast({ tone: 'neutral', message: 'Стенд работает в демо-режиме' })}
      >
        Neutral
      </Button>
    </div>
  );
}

function DialogDemo() {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        Открыть диалог
      </Button>
      <Dialog
        open={open}
        title="Новая задача"
        description="Демо-диалог: данные остаются на стенде и никуда не отправляются."
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Отмена</Button>
            <Button
              variant="primary"
              onClick={() => setOpen(false)}
            >
              Применить
            </Button>
          </>
        }
      >
        <Input
          label="Название задачи"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Например, миграция тарифов"
        />
      </Dialog>
    </>
  );
}

function DrawerDemo() {
  const [open, setOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);

  return (
    <>
      <Button onClick={() => setOpen(true)}>Открыть панель</Button>
      <Button onClick={() => setPanelOpen(true)}>Открыть немодальную панель</Button>
      <Drawer
        open={panelOpen}
        modal={false}
        title="AT-102 · Контекстная панель"
        onClose={() => setPanelOpen(false)}
        actions={
          <IconButton label="Развернуть панель" size="sm">
            <IconPlus size={14} />
          </IconButton>
        }
      >
        <p className="ds-kit-note">
          Немодальная панель (modal=false): без затемнения и focus trap —
          рабочая область остаётся доступной, фокус не перехватывается.
        </p>
      </Drawer>
      <Drawer
        open={open}
        title="AT-102 · Согласовать модель данных"
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Закрыть</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Сохранить
            </Button>
          </>
        }
      >
        <div className="kit-drawer-meta">
          <StatusBadge tone={TASK_STATUS_META.review.tone}>
            {TASK_STATUS_META.review.label}
          </StatusBadge>
          <Tag>Высокий приоритет</Tag>
          <span className="kit-assignee">
            <Avatar name="Тимур Хайруллин" size={30} portrait="/portraits/p02.webp" />
            Тимур Хайруллин
          </span>
        </div>
        <p className="ds-kit-note">
          Боковая панель для адресуемых карточек сущностей: детали справа,
          содержимое экрана остаётся доступным.
        </p>
      </Drawer>
    </>
  );
}

function showcaseColumns(): Array<DataTableColumn<DemoTask>> {
  return [
    {
      key: 'task',
      header: 'Задача',
      sortValue: (task) => task.id,
      render: (task) => (
        <span className="kit-task-cell">
          <span className="kit-task-cell-id">{task.id}</span>
          <span className="kit-task-cell-title">{task.title}</span>
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Статус',
      render: (task) => (
        <StatusBadge tone={TASK_STATUS_META[task.status].tone}>
          {TASK_STATUS_META[task.status].label}
        </StatusBadge>
      ),
    },
    {
      key: 'priority',
      header: 'Приоритет',
      render: (task) => (
        <StatusBadge tone={TASK_PRIORITY_META[task.priority].tone}>
          {TASK_PRIORITY_META[task.priority].label}
        </StatusBadge>
      ),
    },
    {
      key: 'assignee',
      header: 'Исполнитель',
      render: (task) => {
        const member = colleagueById(task.assigneeId);
        return (
          <span className="kit-assignee">
            <Avatar name={member.name} size={24} portrait={member.portrait} />
            {member.name}
          </span>
        );
      },
    },
    {
      key: 'due',
      header: 'Срок',
      sortValue: (task) => task.due,
      render: (task) => <span className="kit-due">{task.due}</span>,
    },
  ];
}


function ExtendedDemo() {
  const [filter, setFilter] = useState('all');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [linkTab, setLinkTab] = useState('overview');

  return (
    <div className="ds-kit-stack">
      <p className="ds-kit-sub">Menu</p>
      <div className="ds-kit-row">
        <Menu
          label="Действия задачи"
          trigger={
            <>
              <IconMore size={16} /> Действия
            </>
          }
          items={[
            { id: 'edit', label: 'Редактировать', icon: <IconEdit size={14} />, onSelect: () => undefined },
            { id: 'copy', label: 'Дублировать', icon: <IconCopy size={14} />, onSelect: () => undefined },
            { id: 'stop', label: 'Остановить', icon: <IconStop size={14} />, danger: true, onSelect: () => undefined },
            { id: 'locked', label: 'Недоступный пункт', disabled: true, onSelect: () => undefined },
          ]}
        />
        <span className="ds-kit-note">
          Стрелки/Home/End двигают фокус по пунктам, Escape закрывает и возвращает фокус на кнопку.
        </span>
      </div>

      <p className="ds-kit-sub">FilterChip</p>
      <div className="ds-kit-row">
        <FilterChip selected={filter === 'all'} onClick={() => setFilter('all')} count={12}>
          Все
        </FilterChip>
        <FilterChip selected={filter === 'mine'} onClick={() => setFilter('mine')} count={4}>
          Мои
        </FilterChip>
        <FilterChip selected={filter === 'review'} onClick={() => setFilter('review')} count={2}>
          На проверке
        </FilterChip>
        <FilterChip disabled>Недоступный</FilterChip>
      </div>

      <p className="ds-kit-sub">HelpHint и Tooltip</p>
      <div className="ds-kit-row">
        <HelpHint text="Уровень формальности карточки: L0 — самая простая" />
        <Tooltip text="Подсказка появляется по наведению и фокусу">
          <span className="ds-kit-note">Наведите на меня</span>
        </Tooltip>
      </div>

      <p className="ds-kit-sub">LinkButton и вкладки-ссылки</p>
      <div className="ds-kit-row">
        <LinkButton href="#extended" variant="primary">
          Открыть раздел
        </LinkButton>
        <LinkButton href="#extended" icon={<IconExternal size={14} />}>
          Внешняя ссылка
        </LinkButton>
      </div>
      <LinkTabs
        ariaLabel="Вкладки-ссылки (демо)"
        value={linkTab}
        items={[
          { id: 'overview', label: 'Обзор', href: '#extended' },
          { id: 'tasks', label: 'Задачи', href: '#extended', badge: 3 },
          { id: 'team', label: 'Команда', href: '#extended' },
        ]}
      />
      <div className="ds-kit-row">
        <Button size="sm" onClick={() => setLinkTab('overview')}>
          Активна «Обзор»
        </Button>
        <Button size="sm" onClick={() => setLinkTab('tasks')}>
          Активна «Задачи»
        </Button>
      </div>

      <p className="ds-kit-sub">StatusIndicator</p>
      <div className="ds-kit-row">
        <StatusIndicator tone="online" label="Онлайн" />
        <StatusIndicator tone="pending" label="Подключение…" />
        <StatusIndicator tone="offline" label="Нет соединения" />
      </div>
      <p className="ds-kit-sub">Breadcrumbs</p>
      <Breadcrumbs
        ariaLabel="Хлебные крошки (демо)"
        items={[
          { label: 'AppTrek', href: '#extended' },
          { label: 'Настройки' },
        ]}
      />

      <p className="ds-kit-sub">SettingsActionBar</p>
      <SettingsActionBar
        onCancel={() => undefined}
        cancelLabel="Отмена"
        onSave={() => undefined}
        saveLabel="Сохранить изменения"
      >
        <Button size="sm" variant="danger">
          Аварийная остановка
        </Button>
      </SettingsActionBar>

      <p className="ds-kit-sub">Markdown</p>
      <Markdown content={'## Сводка\n\nТекст с **жирным** и `кодом`.\n\n- пункт один\n- пункт два'} />

      <p className="ds-kit-sub">ConfirmDialog</p>
      <div className="ds-kit-row">
        <Button variant="danger" onClick={() => setConfirmOpen(true)}>
          Открыть подтверждение
        </Button>
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => setConfirmOpen(false)}
        title="Остановить задачу?"
        description="Действие необратимо в рамках демо-стенда."
        confirmLabel="Остановить"
        cancelLabel="Отмена"
        danger
      />
    </div>
  );
}

export function KitComponents() {
  return (
    <>
      <h1 className="ds-kit-title">AppTrek UI Kit</h1>
      <p className="ds-kit-lede">
        Витрина дизайн-системы AppTrek 2.0: токены, компоненты и паттерны. Стенд
        доступен только в dev-режиме, все данные синтетические.
      </p>
      <nav className="ds-kit-anchors" aria-label="Секции витрины">
        {SECTIONS.map(([id, label]) => (
          <a key={id} href={`#${id}`}>
            {label}
          </a>
        ))}
      </nav>

      <section className="ds-kit-section" id="palette">
        <h2 className="ds-kit-h2">Палитра и типографика</h2>
        <div className="kit-token-grid">
          {COLOR_TOKENS.map((entry) => (
            <div key={entry.token} className="kit-swatch">
              <span
                className="kit-swatch-color"
                style={{ background: `var(${entry.token})` }}
                aria-hidden="true"
              />
              <span className="kit-swatch-name">{entry.token}</span>
              <span className="kit-swatch-role">{entry.role}</span>
            </div>
          ))}
        </div>

        <p className="ds-kit-sub">Типографическая шкала</p>
        <div className="ds-kit-stack">
          {TYPE_SCALE.map((entry) => (
            <div key={entry.token} className="kit-type-row">
              <span
                className="kit-type-sample"
                style={{ fontSize: `var(${entry.token})` }}
              >
                AppTrek — дизайн-система
              </span>
              <span className="kit-type-meta">
                {entry.token} · {entry.px}px · {entry.role}
              </span>
            </div>
          ))}
          {WEIGHTS.map((entry) => (
            <div key={entry.weight} className="kit-type-row">
              <span
                className="kit-type-sample"
                style={{ fontSize: 'var(--text-md)', fontWeight: entry.weight }}
              >
                Начертание {entry.weight}
              </span>
              <span className="kit-type-meta">{entry.role}</span>
            </div>
          ))}
          <div className="kit-type-row">
            <span className="kit-type-sample kit-num" style={{ fontSize: 'var(--text-lg)' }}>
              1 250 000 · 98,7% · 0123456789
            </span>
            <span className="kit-type-meta">tabular-nums — цифры одной ширины</span>
          </div>
        </div>

        <p className="ds-kit-sub">Шкала отступов</p>
        <div className="ds-kit-stack">
          {SPACING_SCALE.map((entry) => (
            <div key={entry.token} className="kit-space-row">
              <span
                className="kit-space-bar"
                style={{ width: `var(${entry.token})` }}
                aria-hidden="true"
              />
              <span className="kit-space-meta">
                {entry.token} · {entry.px}px
              </span>
            </div>
          ))}
        </div>

        <p className="ds-kit-sub">Радиусы и тени</p>
        <div className="ds-kit-row">
          {RADII.map((entry) => (
            <span
              key={entry.token}
              className="kit-radius-box"
              style={{ borderRadius: `var(${entry.token})` }}
            >
              <span>{entry.token}</span>
              <span>{entry.label}</span>
            </span>
          ))}
        </div>
        <div className="ds-kit-row" style={{ marginTop: 'var(--sp-6)' }}>
          <span className="kit-shadow-box" style={{ boxShadow: 'var(--shadow-drop)' }}>
            --shadow-drop · карточки и панели
          </span>
          <span className="kit-shadow-box" style={{ boxShadow: 'var(--shadow-modal)' }}>
            --shadow-modal · диалоги
          </span>
        </div>
      </section>

      <section className="ds-kit-section" id="buttons">
        <h2 className="ds-kit-h2">Кнопки и иконки</h2>
        <p className="ds-kit-sub">Варианты и размеры</p>
        <div className="ds-kit-stack">
          {(['sm', 'md', 'lg'] as const).map((size) => (
            <div key={size} className="ds-kit-row">
              <Button variant="primary" size={size}>Primary</Button>
              <Button variant="secondary" size={size}>Secondary</Button>
              <Button variant="ghost" size={size}>Ghost</Button>
              <Button variant="danger" size={size}>Danger</Button>
              <span className="ds-kit-note">size=&quot;{size}&quot;</span>
            </div>
          ))}
        </div>
        <p className="ds-kit-sub">Состояния и иконки</p>
        <div className="ds-kit-row">
          <Button variant="primary" icon={<IconPlus size={16} />}>С иконкой</Button>
          <Button iconRight={<IconExternal size={14} />}>Иконка справа</Button>
          <Button disabled>Недоступна</Button>
          <PendingButtonDemo />
        </div>
        <p className="ds-kit-sub">IconButton</p>
        <div className="ds-kit-row">
          <IconButton label="Открыть поиск">
            <IconSearch size={16} />
          </IconButton>
          <IconButton label="Добавить участника" variant="secondary">
            <IconPlus size={16} />
          </IconButton>
          <IconButton label="Обновить данные" variant="secondary" size="sm">
            <IconRefresh size={14} />
          </IconButton>
        </div>
        <p className="ds-kit-sub">Каталог иконок</p>
        <div className="kit-icon-grid">
          {ICON_CATALOG.map((entry) => (
            <span key={entry.name} className="kit-icon-cell">
              {entry.icon}
              <span className="kit-icon-name">{entry.name}</span>
            </span>
          ))}
        </div>
      </section>

      <section className="ds-kit-section" id="fields">
        <h2 className="ds-kit-h2">Поля и элементы управления</h2>
        <FieldsDemo />
        <p className="ds-kit-sub">Фокус с клавиатуры (focus-visible)</p>
        <div className="ds-kit-row">
          <Button variant="secondary">Кнопка для Tab-фокуса</Button>
          <div style={{ width: 240 }}>
            <Input label="Поле для Tab-фокуса" placeholder="Перейдите с клавиатуры" />
          </div>
          <span className="ds-kit-note">Фокус выделяется рамкой --focus.</span>
        </div>
      </section>

      <section className="ds-kit-section" id="avatars">
        <h2 className="ds-kit-h2">Аватары</h2>
        <p className="ds-kit-sub">Портреты: 38 / 48 / 76</p>
        <div className="ds-kit-row">
          <Avatar name="Даша" size={38} portrait="/portraits/dasha.webp" status="online" />
          <Avatar name="Макс Соколов" size={48} portrait="/portraits/p01.webp" status="busy" />
          <Avatar name="Тимур Хайруллин" size={76} portrait="/portraits/p02.webp" status="offline" />
          <Avatar name="Елена Крылова" size={38} portrait="/portraits/p03.webp" />
          <Avatar name="Алексей Ветров" size={38} portrait="/portraits/p04.webp" status="busy" />
        </div>
        <p className="ds-kit-sub">Монограммы: 24 / 30 / 38</p>
        <div className="ds-kit-row">
          <Avatar name="Ника Белова" size={24} />
          <Avatar name="Ольга Петрова" size={30} />
          <Avatar name="Сергей Иванов" size={38} />
        </div>
        <p className="ds-kit-sub">Пример имени</p>
        <div className="ds-kit-row">
          <Avatar name="Дмитрий Орлов" size={30} portrait="/portraits/p06.webp" />
          <span className="ds-kit-note">Дмитрий Орлов — участник проекта</span>
        </div>
      </section>

      <section className="ds-kit-section" id="cards">
        <h2 className="ds-kit-h2">Карточки и таблицы</h2>
        <p className="ds-kit-sub">Card</p>
        <div className="kit-cards-grid">
          <Card
            title="Проект «Миграция биллинга»"
            subtitle="Обновлено 12 минут назад"
            actions={
              <IconButton label="Действия карточки" size="sm">
                <IconMore size={14} />
              </IconButton>
            }
            footer={<span className="ds-kit-note">Footer карточки: вторичные действия</span>}
          >
            <p className="ds-kit-note">
              Основная карточка: заголовок, подпись, действия и нижний колонтитул.
            </p>
          </Card>
          <Card compact title="Компактная карточка">
            <p className="ds-kit-note">Уменьшенные отступы для плотных списков.</p>
          </Card>
          <Card interactive title="Интерактивная карточка" subtitle="Клик открывает детали">
            <p className="ds-kit-note">При наведении рамка подсвечивается акцентом.</p>
          </Card>
        </div>

        <p className="ds-kit-sub">Metric</p>
        <div className="kit-demo-metrics" style={{ maxWidth: 720 }}>
          <Card compact>
            <Metric label="Задач в работе" value="5" hint="нейтральный тон" />
          </Card>
          <Card compact>
            <Metric label="Просрочено" value="1" tone="warning" hint="требует внимания" />
          </Card>
          <Card compact>
            <Metric label="Готово за неделю" value="12" tone="success" hint="+3 к прошлой неделе" />
          </Card>
        </div>

        <p className="ds-kit-sub">Alert</p>
        <div className="ds-kit-stack">
          <Alert tone="info" title="Плановое обслуживание">
            Обновление демо-среды в субботу с 22:00 до 23:00.
          </Alert>
          <Alert tone="warning" title="Бюджет почти исчерпан">
            Использовано 92% месячного лимита токенов.
          </Alert>
          <Alert tone="danger" title="Ошибка синхронизации">
            Провайдер недоступен — повторите попытку позже.
          </Alert>
        </div>

        <p className="ds-kit-sub">DataTable</p>
        <DataTable
          rows={DEMO_TASKS.slice(0, 6)}
          columns={showcaseColumns()}
          rowKey={(task) => task.id}
          ariaLabel="Демонстрационная таблица"
          minWidth={720}
        />
      </section>

      <section className="ds-kit-section" id="nav">
        <h2 className="ds-kit-h2">Навигационные элементы</h2>
        <div className="kit-nav-demo">
          <NavSection
            title="Проект"
            action={
              <IconButton label="Создать проект" size="sm">
                <IconPlus size={14} />
              </IconButton>
            }
          >
            <NavItem
              icon={<IconOverview size={16} />}
              label="Обзор"
              href="#nav"
              active
            />
            <NavItem
              icon={<IconTasks size={16} />}
              label="Задачи"
              href="#nav"
              count="8"
            />
            <NavItem icon={<IconTeam size={16} />} label="Команда" href="#nav" />
            <NavItem icon={<IconSettings size={16} />} label="Настройки" />
          </NavSection>
        </div>
        <p className="ds-kit-sub">Breadcrumbs</p>
        <Breadcrumbs
          ariaLabel="Хлебные крошки (демо)"
          items={[
            { label: 'AppTrek', href: '#nav' },
            { label: 'Альфа', href: '#nav' },
            { label: 'Задачи' },
          ]}
        />
        <p className="ds-kit-sub">Tabs</p>
        <TabsDemo />
      </section>

      <section className="ds-kit-section" id="statuses">
        <h2 className="ds-kit-h2">Статусы и уведомления</h2>
        <p className="ds-kit-sub">StatusBadge — все тоны</p>
        <div className="ds-kit-row">
          <StatusBadge tone="success">Готово</StatusBadge>
          <StatusBadge tone="warning">На проверке</StatusBadge>
          <StatusBadge tone="danger">Просрочено</StatusBadge>
          <StatusBadge tone="info">В работе</StatusBadge>
          <StatusBadge tone="neutral">Ожидает</StatusBadge>
          <StatusBadge tone="accent">Новый этап</StatusBadge>
        </div>
        <p className="ds-kit-sub">Tag</p>
        <div className="ds-kit-row">
          <Tag>dev</Tag>
          <Tag>Внутренний проект</Tag>
          <Tag>ИИ-коллега</Tag>
        </div>
        <p className="ds-kit-sub">Тосты</p>
        <ToastButtonsDemo />
      </section>

      <section className="ds-kit-section" id="dialogs">
        <h2 className="ds-kit-h2">Диалоговые окна</h2>
        <div className="ds-kit-row">
          <DialogDemo />
          <DrawerDemo />
          <span className="ds-kit-note">
            Диалог закрывается по Escape, крестику и клику по подложке.
          </span>
        </div>
      </section>

      <section className="ds-kit-section" id="states">
        <h2 className="ds-kit-h2">Состояния</h2>
        <div className="kit-cards-grid">
          <Card compact>
            <EmptyState
              title="Задач нет"
              description="Создайте первую задачу проекта"
              action={
                <Button variant="primary" size="sm">
                  Создать
                </Button>
              }
            />
          </Card>
          <Card compact>
            <LoadingState label="Загрузка задач…" />
          </Card>
          <Card compact>
            <ErrorState description="Сервер недоступен (демо-пример)" />
          </Card>
        </div>
      </section>

      <section className="ds-kit-section" id="extended">
        <h2 className="ds-kit-h2">Расширение библиотеки</h2>
        <ExtendedDemo />
      </section>
    </>
  );
}
