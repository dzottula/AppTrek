import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Task, TaskState } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useEventReload } from '../app/useEventReload';
import { STATE_LABEL } from '../pages/Board';
import { priorities } from './Staffing';

const STATE_ORDER: TaskState[] = ['in_progress', 'in_review', 'planned', 'idea', 'done'];

type Candidate = { id: string; name: string };

/**
 * Список реальных задач проекта в области плана (PRJ-01.4): status, приоритет,
 * исполнитель и переход в карточку любой задачи. Данные — существующий
 * GET /projects/{id}/tasks; никаких параллельных источников.
 */
export function ProjectPlanTasks({ projectId, candidates }: { projectId: string; candidates: Candidate[] }) {
  const { t } = useI18n();
  const client = useApiClient();
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const list = await client.listTasks(projectId);
      setTasks(list);
      setError('');
    } catch (err) {
      setError(describeApiError(err, t).message);
    }
  }, [client, projectId, t]);

  useEffect(() => { void load(); }, [load]);

  useEventReload(() => { void load(); }, (event) => event.project_id === projectId && (
    event.type.startsWith('task.') || event.type === 'management.channel_changed'
    || event.type === 'project.management_changed'));

  const names = new Map(candidates.map(person => [person.id, person.name]));
  const ordered = [...(tasks ?? [])].filter(task => !task.archived).sort((a, b) =>
    STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.number - b.number);

  const assignee = (task: Task) => {
    if (!task.assignee_participant_id) return t('plan.unassigned');
    return names.get(task.assignee_participant_id) ?? task.assignee_participant_id.slice(0, 8);
  };

  return <section className="panel stack" aria-label={t('plan.tasksTitle')} data-testid="plan-tasks">
    <div className="row between wrap">
      <h3>{t('plan.tasksTitle')}</h3>
      <span className="muted">{t('plan.tasksTotal')} · {ordered.length}</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {tasks === null ? <p className="muted">{t('common.loading')}</p> : ordered.length === 0 ? (
      <p className="muted">{t('plan.tasksEmpty')}</p>
    ) : (
      <ul className="plan-task-list">
        {ordered.map(task => <li key={task.id} className="plan-task" data-state={task.state}>
          <span className={`state-badge state-${task.state}`}>{t(STATE_LABEL[task.state])}</span>
          <Link className="plan-task-title" to={`/tasks/${task.id}`}>#{task.number} {task.title}</Link>
          <span className="chip">{t(priorities[task.priority ?? 'normal'])}</span>
          <span className="muted plan-task-assignee">{t('staff.assignment')} · {assignee(task)}</span>
        </li>)}
      </ul>
    )}
  </section>;
}
