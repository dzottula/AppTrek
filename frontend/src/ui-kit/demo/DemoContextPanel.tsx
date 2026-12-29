import { useState } from 'react';
import {
  Alert,
  Avatar,
  Button,
  Card,
  Drawer,
  Input,
  Select,
  StatusBadge,
  Tabs,
  Tag,
  Textarea,
  useToast,
  type SelectOption,
} from '../../shared/ds';
import { DemoShell } from '../DemoShell';
import {
  DEMO_COLLEAGUES,
  DEMO_TASKS,
  TASK_STATUS_META,
  colleagueById,
} from './demoData';

const ASSIGNEE_OPTIONS: SelectOption[] = DEMO_COLLEAGUES.map((member) => ({
  value: member.id,
  label: member.name,
}));

const PANEL_TABS = [
  { id: 'details', label: 'Детали' },
  { id: 'discussion', label: 'Обсуждение' },
  { id: 'history', label: 'История' },
];

const DISCUSSION = [
  {
    authorId: 'maks',
    time: 'Сегодня, 10:24',
    text: 'Синхронизация готова на тестовой среде: коммиты привязываются к задаче автоматически.',
  },
  {
    authorId: 'elena',
    time: 'Сегодня, 11:02',
    text: 'Добавьте в статус-отчёт ссылки на связанные задачи, чтобы аудит совпадал с планом.',
  },
];

const HISTORY = [
  { time: 'Вчера, 18:40', text: 'Статус изменён: «Ожидает» → «В работе».' },
  { time: 'Вчера, 15:12', text: 'Исполнитель: Елена Крылова → Макс Соколов.' },
  { time: '28 декабря, 12:05', text: 'Задача создана из плана этапа «Реализация».' },
];

export function DemoContextPanel() {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState('details');
  const [assignee, setAssignee] = useState('maks');
  const [due, setDue] = useState('2027-02-12');
  const [description, setDescription] = useState(
    DEMO_TASKS.find((task) => task.id === 'AT-104')?.description ?? '',
  );

  return (
    <DemoShell active="panel" title="Задачи проекта">
      <Card title="Список задач" compact>
        <div className="kit-task-rows">
          {DEMO_TASKS.slice(0, 4).map((task) => {
            const member = colleagueById(task.assigneeId);
            const meta = TASK_STATUS_META[task.status];
            return (
              <div key={task.id} className="kit-task-row">
                <span className="kit-task-id">{task.id}</span>
                <span className="kit-task-name">{task.title}</span>
                <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                <span className="kit-task-assignee">
                  <Avatar name={member.name} size={24} portrait={member.portrait} />
                  {member.name}
                </span>
              </div>
            );
          })}
        </div>
      </Card>

      {!open ? (
        <div className="ds-kit-row">
          <Button variant="primary" onClick={() => setOpen(true)}>
            Открыть панель
          </Button>
          <span className="ds-kit-note">
            Контекстная панель закрыта — нажмите кнопку, чтобы вернуть её.
          </span>
        </div>
      ) : null}

      <Drawer
        open={open}
        title="AT-104 · Настроить синхронизацию с GitHub"
        onClose={() => setOpen(false)}
        width={460}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Закрыть</Button>
            <Button
              variant="primary"
              onClick={() => toast({ tone: 'success', message: 'Задача сохранена (демо)' })}
            >
              Сохранить
            </Button>
          </>
        }
      >
        <div className="kit-drawer-meta">
          <StatusBadge tone={TASK_STATUS_META.in_progress.tone}>
            {TASK_STATUS_META.in_progress.label}
          </StatusBadge>
          <Tag>Высокий приоритет</Tag>
          <span className="kit-assignee">
            <Avatar name="Макс Соколов" size={38} portrait="/portraits/p01.webp" />
            Макс Соколов
          </span>
        </div>
        <Tabs
          items={PANEL_TABS}
          value={tab}
          onChange={setTab}
          variant="underline"
          ariaLabel="Панель задачи"
        >
          {tab === 'details' ? (
            <div className="kit-form-stack">
              <Select
                label="Исполнитель"
                options={ASSIGNEE_OPTIONS}
                value={assignee}
                onChange={(event) => setAssignee(event.target.value)}
              />
              <Input
                label="Срок"
                value={due}
                onChange={(event) => setDue(event.target.value)}
              />
              <Textarea
                label="Описание"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <Alert tone="info">
                Изменения остаются на стенде: сервер не используется, данные синтетические.
              </Alert>
            </div>
          ) : tab === 'discussion' ? (
            <div className="kit-discussion">
              {DISCUSSION.map((message) => {
                const member = colleagueById(message.authorId);
                return (
                  <div key={message.time} className="kit-discussion-item">
                    <Avatar name={member.name} size={30} portrait={member.portrait} />
                    <div className="kit-discussion-body">
                      <p className="kit-discussion-text">{message.text}</p>
                      <p className="kit-discussion-meta">
                        {member.name} · {message.time}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="kit-history">
              {HISTORY.map((entry) => (
                <div key={entry.time} className="kit-history-item">
                  <span className="kit-history-time">{entry.time}</span>
                  <p className="kit-history-text">{entry.text}</p>
                </div>
              ))}
            </div>
          )}
        </Tabs>
      </Drawer>
    </DemoShell>
  );
}
