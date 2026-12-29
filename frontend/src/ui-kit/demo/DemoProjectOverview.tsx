import {
  Avatar,
  Button,
  Card,
  Metric,
  StatusBadge,
  Tag,
  useToast,
} from '../../shared/ds';
import { IconCheck, IconClock, IconPlay, IconPlus } from '../../shared/ui/icons';
import { DemoShell } from '../DemoShell';
import {
  DEMO_COLLEAGUES,
  DEMO_FEED,
  DEMO_METRICS,
  DEMO_PLAN_STAGES,
  DEMO_PROJECT,
  DEMO_TASKS,
  TASK_STATUS_META,
  colleagueById,
} from './demoData';

const ACTIVE_TASKS = DEMO_TASKS.filter(
  (task) => task.status === 'in_progress' || task.status === 'review',
).slice(0, 4);

export function DemoProjectOverview() {
  const { toast } = useToast();

  return (
    <DemoShell
      active="overview"
      title="Обзор проекта"
      actions={
        <>
          <Button
            variant="primary"
            icon={<IconPlus size={16} />}
            onClick={() =>
              toast({ tone: 'info', message: 'Создание задачи — демо, ничего не сохраняется' })
            }
          >
            Новая задача
          </Button>
          <Button
            onClick={() => toast({ tone: 'info', message: 'Демо-экран настроек: /ui-kit/settings' })}
          >
            Настройки проекта
          </Button>
        </>
      }
    >
      <header className="kit-demo-pagehead">
        <div>
          <h1 className="kit-demo-h1">{DEMO_PROJECT.name}</h1>
          <p className="kit-demo-subtitle">{DEMO_PROJECT.subtitle}</p>
        </div>
        <div className="kit-demo-pagehead-badges">
          <StatusBadge tone="success">{DEMO_PROJECT.statusLabel}</StatusBadge>
          <Tag>Внутренний проект</Tag>
        </div>
      </header>

      <div className="kit-demo-metrics">
        {DEMO_METRICS.map((metric) => (
          <Card key={metric.label} compact>
            <Metric
              label={metric.label}
              value={metric.value}
              hint={metric.hint}
              tone={metric.tone}
            />
          </Card>
        ))}
      </div>

      <div className="kit-demo-grid">
        <Card title="Этапы плана">
          <ol className="kit-plan">
            {DEMO_PLAN_STAGES.map((stage) => (
              <li
                key={stage.id}
                className={
                  stage.state === 'done'
                    ? 'kit-plan-item kit-plan-item--done'
                    : stage.state === 'current'
                      ? 'kit-plan-item kit-plan-item--current'
                      : 'kit-plan-item'
                }
              >
                <span className="kit-plan-icon" aria-hidden="true">
                  {stage.icon === 'check' ? (
                    <IconCheck size={16} />
                  ) : stage.icon === 'play' ? (
                    <IconPlay size={16} />
                  ) : (
                    <IconClock size={16} />
                  )}
                </span>
                <span>
                  <span className="kit-plan-title">{stage.title}</span>
                  <br />
                  <span className="kit-plan-note">{stage.note}</span>
                </span>
              </li>
            ))}
          </ol>
        </Card>

        <Card title="Активные задачи">
          <div className="kit-task-rows">
            {ACTIVE_TASKS.map((task) => {
              const member = colleagueById(task.assigneeId);
              const meta = TASK_STATUS_META[task.status];
              return (
                <div key={task.id} className="kit-task-row">
                  <span className="kit-task-id">{task.id}</span>
                  <span className="kit-task-name">{task.title}</span>
                  <span className="kit-task-assignee">
                    <Avatar name={member.name} size={24} portrait={member.portrait} />
                    {member.name}
                  </span>
                  <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                </div>
              );
            })}
          </div>
        </Card>

        <Card title="Лента событий">
          <div className="kit-feed">
            {DEMO_FEED.map((event) => {
              const member = colleagueById(event.authorId);
              return (
                <div key={event.id} className="kit-feed-item">
                  <Avatar name={member.name} size={30} portrait={member.portrait} />
                  <div className="kit-feed-body">
                    <p className="kit-feed-text">{event.text}</p>
                    <p className="kit-feed-meta">
                      {member.name} · {event.time}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <Card
          title="Команда проекта"
          actions={<Tag>6 участников</Tag>}
        >
          <div className="kit-team-row">
            {DEMO_COLLEAGUES.map((member) => (
              <span key={member.id} className="kit-team-chip">
                <Avatar
                  name={member.name}
                  size={38}
                  portrait={member.portrait}
                  status={member.status}
                />
                <span className="kit-team-chip-name">{member.name}</span>
              </span>
            ))}
          </div>
        </Card>
      </div>
    </DemoShell>
  );
}
