import type { StatusTone } from '../../shared/ds';

export type DemoColleagueStatus = 'online' | 'offline' | 'busy';

export interface DemoColleague {
  id: string;
  name: string;
  role: string;
  portrait?: string;
  status: DemoColleagueStatus;
  kind: 'ai' | 'human';
  description: string;
}

export const DEMO_COLLEAGUES: DemoColleague[] = [
  {
    id: 'dasha',
    name: 'Даша',
    role: 'Системный секретарь',
    portrait: '/portraits/dasha.webp',
    status: 'online',
    kind: 'ai',
    description: 'Ведёт расписание проекта, собирает статусы и напоминает о сроках.',
  },
  {
    id: 'maks',
    name: 'Макс Соколов',
    role: 'Ведущий инженер',
    portrait: '/portraits/p01.webp',
    status: 'online',
    kind: 'ai',
    description: 'Готовит технические решения миграции и собирает ревью изменений.',
  },
  {
    id: 'timur',
    name: 'Тимур Хайруллин',
    role: 'Ревьюер',
    portrait: '/portraits/p02.webp',
    status: 'online',
    kind: 'ai',
    description: 'Проверяет задачи перед приёмкой и следит за качеством релизов.',
  },
  {
    id: 'elena',
    name: 'Елена Крылова',
    role: 'Аналитик',
    portrait: '/portraits/p03.webp',
    status: 'offline',
    kind: 'human',
    description: 'Собирает требования и описывает сценарии тарификации биллинга.',
  },
  {
    id: 'alexey',
    name: 'Алексей Ветров',
    role: 'DevOps',
    portrait: '/portraits/p04.webp',
    status: 'busy',
    kind: 'ai',
    description: 'Отвечает за среды, деплой и наблюдаемость расчётного сервиса.',
  },
  {
    id: 'nika',
    name: 'Ника Белова',
    role: 'Дизайнер',
    portrait: '/portraits/p05.webp',
    status: 'online',
    kind: 'human',
    description: 'Обновляет интерфейс личного кабинета и следит за дизайн-токенами.',
  },
];

export function colleagueById(id: string): DemoColleague {
  return DEMO_COLLEAGUES.find((colleague) => colleague.id === id) ?? DEMO_COLLEAGUES[0];
}

export const MEMBER_STATUS_META: Record<
  DemoColleagueStatus,
  { label: string; tone: StatusTone }
> = {
  online: { label: 'В сети', tone: 'success' },
  busy: { label: 'Занят', tone: 'warning' },
  offline: { label: 'Не в сети', tone: 'neutral' },
};

export const DEMO_PROJECT = {
  name: 'Миграция биллинга',
  subtitle: 'Перенос начислений на новый расчётный движок без остановки сервиса.',
  statusLabel: 'В работе',
};

export type DemoPlanStageState = 'done' | 'current' | 'future';
export type DemoPlanStageIcon = 'check' | 'play' | 'clock';

export interface DemoPlanStage {
  id: string;
  title: string;
  state: DemoPlanStageState;
  icon: DemoPlanStageIcon;
  note: string;
}

export const DEMO_PLAN_STAGES: DemoPlanStage[] = [
  { id: 'audit', title: 'Аудит', state: 'done', icon: 'check', note: 'Завершён 20 декабря' },
  { id: 'design', title: 'Проектирование', state: 'done', icon: 'check', note: 'Завершён 27 декабря' },
  { id: 'impl', title: 'Реализация', state: 'current', icon: 'play', note: 'Текущий этап · 3 задачи в работе' },
  { id: 'accept', title: 'Приёмка', state: 'future', icon: 'clock', note: 'Запланирован на март 2027' },
];

export type DemoTaskStatus = 'in_progress' | 'review' | 'done' | 'waiting';
export type DemoTaskPriority = 'high' | 'medium' | 'low';

export interface DemoTask {
  id: string;
  title: string;
  status: DemoTaskStatus;
  priority: DemoTaskPriority;
  assigneeId: string;
  due: string;
  description: string;
}

export const TASK_STATUS_META: Record<DemoTaskStatus, { label: string; tone: StatusTone }> = {
  in_progress: { label: 'В работе', tone: 'info' },
  review: { label: 'На проверке', tone: 'warning' },
  done: { label: 'Готово', tone: 'success' },
  waiting: { label: 'Ожидает', tone: 'neutral' },
};

export const TASK_PRIORITY_META: Record<DemoTaskPriority, { label: string; tone: StatusTone }> = {
  high: { label: 'Высокий', tone: 'danger' },
  medium: { label: 'Средний', tone: 'warning' },
  low: { label: 'Низкий', tone: 'neutral' },
};

export const DEMO_TASKS: DemoTask[] = [
  {
    id: 'AT-101',
    title: 'Аудит текущей схемы тарифов',
    status: 'done',
    priority: 'medium',
    assigneeId: 'elena',
    due: '2027-01-15',
    description: 'Собрать и описать действующие правила тарификации для миграции.',
  },
  {
    id: 'AT-102',
    title: 'Согласовать модель данных с финансами',
    status: 'review',
    priority: 'high',
    assigneeId: 'timur',
    due: '2027-01-22',
    description: 'Проверить соответствие новой схемы учёту выручки и отчётности.',
  },
  {
    id: 'AT-103',
    title: 'Перенести начисления на новый движок',
    status: 'in_progress',
    priority: 'high',
    assigneeId: 'maks',
    due: '2027-02-05',
    description: 'Пошаговый перенос расчётов с двойной записью на переходный период.',
  },
  {
    id: 'AT-104',
    title: 'Настроить синхронизацию с GitHub',
    status: 'in_progress',
    priority: 'high',
    assigneeId: 'maks',
    due: '2027-02-12',
    description: 'Связать коммиты и ревью с задачами миграции для статус-отчётов.',
  },
  {
    id: 'AT-105',
    title: 'Обновить экран счетов в кабинете',
    status: 'waiting',
    priority: 'medium',
    assigneeId: 'nika',
    due: '2027-02-20',
    description: 'Показывать историю начислений по новому движку в личном кабинете.',
  },
  {
    id: 'AT-106',
    title: 'Настроить бюджетные алерты',
    status: 'in_progress',
    priority: 'low',
    assigneeId: 'alexey',
    due: '2027-02-18',
    description: 'Предупреждать команду о приближении к лимитам расходов сред.',
  },
  {
    id: 'AT-107',
    title: 'Прогнать приёмочные сценарии',
    status: 'waiting',
    priority: 'medium',
    assigneeId: 'elena',
    due: '2027-03-01',
    description: 'Чек-лист приёмки перед отключением старого расчётного контура.',
  },
  {
    id: 'AT-108',
    title: 'Задокументировать интеграционные API',
    status: 'review',
    priority: 'low',
    assigneeId: 'timur',
    due: '2027-02-25',
    description: 'Описание эндпоинтов и примеров для внешних систем-потребителей.',
  },
];

export interface DemoMetric {
  label: string;
  value: string;
  hint?: string;
  tone?: 'neutral' | 'warning' | 'success';
}

export const DEMO_METRICS: DemoMetric[] = [
  { label: 'Задач в работе', value: '5' },
  { label: 'Просрочено', value: '1', hint: 'АТ-105: ожидает макета', tone: 'warning' },
  { label: 'Готово за неделю', value: '12', hint: '+3 к прошлой неделе', tone: 'success' },
  { label: 'Участников', value: '6' },
];

export interface DemoFeedEvent {
  id: string;
  authorId: string;
  time: string;
  text: string;
}

export const DEMO_FEED: DemoFeedEvent[] = [
  {
    id: 'feed-1',
    authorId: 'maks',
    time: '12 мин назад',
    text: 'Перенёс начисления тестового периода на новый движок, расхождений нет.',
  },
  {
    id: 'feed-2',
    authorId: 'timur',
    time: '40 мин назад',
    text: 'Одобрил схему данных после правок по учёту выручки.',
  },
  {
    id: 'feed-3',
    authorId: 'dasha',
    time: '1 ч назад',
    text: 'Собрала статус-встречу команды на 16:00 и разослала повестку.',
  },
  {
    id: 'feed-4',
    authorId: 'alexey',
    time: '2 ч назад',
    text: 'Настроил алерты по расходу бюджета тестовой среды.',
  },
  {
    id: 'feed-5',
    authorId: 'elena',
    time: '3 ч назад',
    text: 'Готовит чек-лист приёмочных сценариев к мартовской приёмке.',
  },
];

export const DEMO_SETTINGS_DEFAULTS = {
  model: 'glm-5.3-flash',
  autoModel: true,
  baseUrl: 'http://localhost:8081/v1',
  systemPrompt:
    'Ты помогаешь команде вести проект: кратко резюмируешь обсуждения, следишь за сроками и предлагаешь следующие шаги.',
  emailNotifications: true,
  budgetNotifications: true,
};
