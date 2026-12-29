import { useI18n } from '../i18n';
import { TaskTree, useTaskStructure } from './TaskTree';

export function ProjectPlanTasks({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { data, error } = useTaskStructure(projectId);
  const count = data?.tasks.filter(task => !task.archived).length;
  return <section className="panel stack plan-tree-column" aria-label={t('plan.tasksTitle')} data-testid="plan-tasks">
    <div className="row between wrap">
      <h3>{t('plan.tasksTitle')}</h3>
      {count !== undefined && <span className="muted">{t('plan.tasksTotal')} · {count}</span>}
    </div>
    {data?.plan && <p className="muted">{t('structure.planProgress')} · {data.plan.completed}/{data.plan.total}</p>}
    {error && <p role="alert">{error}</p>}
    {!data && !error && <p className="muted">{t('common.loading')}</p>}
    {data && (count || data.directions.length
      ? <TaskTree projectId={projectId} data={data} compact />
      : <p className="muted">{t('plan.tasksEmpty')}</p>)}
  </section>;
}
