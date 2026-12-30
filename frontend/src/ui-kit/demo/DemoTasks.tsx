import { useMemo, useState } from 'react';
import {
  Avatar,
  Button,
  DataTable,
  SearchInput,
  Select,
  StatusBadge,
  Tabs,
  useToast,
  type DataTableColumn,
  type SelectOption,
} from '../../shared/ds';
import { IconPlus } from '../../shared/ui/icons';
import { DemoShell } from '../DemoShell';
import {
  DEMO_TASKS,
  TASK_PRIORITY_META,
  TASK_STATUS_META,
  colleagueById,
  type DemoTask,
  type DemoTaskStatus,
} from './demoData';

const STATUS_TABS = [
  { id: 'all', label: 'Все' },
  { id: 'in_progress', label: 'В работе' },
  { id: 'review', label: 'На проверке' },
  { id: 'done', label: 'Готово' },
];

const STATUS_OPTIONS: SelectOption[] = [
  { value: 'all', label: 'Все статусы' },
  { value: 'in_progress', label: 'В работе' },
  { value: 'review', label: 'На проверке' },
  { value: 'done', label: 'Готово' },
  { value: 'waiting', label: 'Ожидает' },
];

export function DemoTasks() {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [tab, setTab] = useState('all');

  const rows = useMemo(
    () =>
      DEMO_TASKS.filter((task) => {
        if (tab !== 'all' && task.status !== (tab as DemoTaskStatus | 'all')) {
          return false;
        }
        if (status !== 'all' && task.status !== (status as DemoTaskStatus | 'all')) {
          return false;
        }
        const needle = query.trim().toLowerCase();
        return !needle || `${task.id} ${task.title}`.toLowerCase().includes(needle);
      }),
    [query, status, tab],
  );

  const columns: Array<DataTableColumn<DemoTask>> = [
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

  return (
    <DemoShell
      active="tasks"
      title="Задачи проекта"
      actions={
        <Button
          variant="primary"
          icon={<IconPlus size={16} />}
          onClick={() =>
            toast({ tone: 'info', message: 'Создание задачи — демо, ничего не сохраняется' })
          }
        >
          Новая задача
        </Button>
      }
    >
      <div className="kit-toolbar">
        <SearchInput
          ariaLabel="Поиск задач"
          value={query}
          onChange={setQuery}
          placeholder="ID или название"
          className="kit-toolbar-search"
        />
        <Select
          label="Статус"
          options={STATUS_OPTIONS}
          value={status}
          onChange={(event) => setStatus(event.target.value)}
          containerClassName="kit-toolbar-filter"
        />
      </div>
      <Tabs
        items={STATUS_TABS}
        value={tab}
        onChange={setTab}
        variant="pills"
        ariaLabel="Фильтр задач по статусу"
      />
      <DataTable
        rows={rows}
        columns={columns}
        rowKey={(task) => task.id}
        ariaLabel="Таблица задач проекта"
        emptyText="Нет задач с этим статусом"
        minWidth={680}
        onRowClick={(task) =>
          toast({ tone: 'info', message: `Открыта задача ${task.id} (демо)` })
        }
      />
    </DemoShell>
  );
}
