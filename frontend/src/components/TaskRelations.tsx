import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { ProjectMember, Task, TaskLinkKind, TaskStructureRow } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { Button, Dialog, LoadingState } from '../shared/ui';
import { TaskCreateDialog } from './TaskCreateDialog';
import { DirectionDialog, taskTreeUrl, useTaskStructure } from './TaskTree';

type Action = 'child' | 'continuation' | 'related' | 'related-task' | 'direction' | 'move' | 'link';

export function TaskRelations({ task, members, nameFor, canWrite, reload }: {
  task: Task;
  members: ProjectMember[];
  nameFor: (id: string | null) => string;
  canWrite: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const { data, error, reload: refreshStructure } = useTaskStructure(task.project_id);
  const [dialog, setDialog] = useState<Action>();
  const [direction, setDirection] = useState('');
  const [parent, setParent] = useState('');
  const [moveSubtree, setMoveSubtree] = useState(false);
  const [target, setTarget] = useState('');
  const [kind, setKind] = useState<TaskLinkKind>('related');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [created, setCreated] = useState<Task>();
  const rows = new Map(data?.tasks.map(row => [row.id, row]));
  const item = rows.get(task.id);
  const group = data?.directions.find(row => row.id === item?.direction_id);
  const children = data?.tasks.filter(row => row.parent_task_id === task.id) ?? [];
  const activeDirections = data?.directions.filter(row => row.id === direction || row.state !== 'archived') ?? [];

  function open(action: Action) {
    setDirection(action === 'related' ? '' : item?.direction_id ?? '');
    setParent(item?.parent_task_id ?? '');
    setMoveSubtree(false);
    setTarget('');
    setKind('related');
    setActionError('');
    setCreated(undefined);
    setDialog(action);
  }

  function taskLink(id: string) {
    const row = rows.get(id);
    return row && <Link className="link" to={`/tasks/${row.id}`}>#{row.number} {row.title}</Link>;
  }

  async function change(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await action();
      setDialog(undefined);
      await Promise.all([refreshStructure(), reload()]);
    } catch (error) {
      setActionError(describeApiError(error, t).message);
    } finally {
      setBusy(false);
    }
  }

  const directionSelect = <select aria-label={t('structure.direction')} value={direction}
    onChange={event => { setDirection(event.target.value); setParent(''); }}>
    <option value="">{t('structure.none')}</option>
    {activeDirections.map(row => <option key={row.id} value={row.id}>{row.code} — {row.name}</option>)}
  </select>;

  const lists = item ? [
    { label: 'structure.children', ids: children.map(child => child.id) },
    { label: 'structure.continuation', ids: item.links.filter(link => link.kind === 'continuation' && !link.incoming).map(link => link.task_id) },
    { label: 'structure.preceding', ids: item.links.filter(link => link.kind === 'continuation' && link.incoming).map(link => link.task_id) },
    { label: 'structure.dependency', ids: item.dependencies },
    { label: 'structure.dependents', ids: item.dependents },
    { label: 'structure.related', ids: item.links.filter(link => link.kind === 'related').map(link => link.task_id) },
  ] as const : [];

  return <section className="card stack">
    <h3>{t('task.tabLinks')}</h3>
    <div className="row wrap">
      <Link className="link" to={taskTreeUrl(task.project_id, task.id)}>{t('structure.showInTree')}</Link>
      <Link className="link" to={`/projects/${task.project_id}/documents`}>{t('task.linksDocuments')}</Link>
    </div>
    {!data && (error ? <p role="alert">{error}</p> : <LoadingState label={t('common.loading')} />)}
    {data && item && <>
      <dl className="kv">
        <dt>{t('structure.direction')}</dt>
        <dd><Link className="link" to={`/projects/${task.project_id}/board?view=tree&direction=${group?.id ?? 'none'}`}>
          {group ? `${group.code} — ${group.name}` : t('structure.none')}
        </Link></dd>
        <dt>{t('structure.parent')}</dt><dd>{item.parent_task_id ? taskLink(item.parent_task_id) : '—'}</dd>
        {lists.filter(list => list.ids.length).map(list => <div key={list.label} className="task-relation-pair">
          <dt>{t(list.label)}</dt>
          <dd><ul>{list.ids.map(id => <li key={id}>
            {taskLink(id)}
            {canWrite && list.label === 'structure.dependency' && <Button disabled={busy}
              onClick={() => void change(() => client.changeTaskLink(task, id, 'dependency', true))}>
              {t('structure.removeDependency')}
            </Button>}
          </li>)}</ul></dd>
        </div>)}
        {data.directions.filter(row => row.origin_task_id === task.id).map(row => <div className="task-relation-pair" key={row.id}>
          <dt>{t('structure.origin')}</dt><dd><Link className="link"
            to={`/projects/${task.project_id}/board?view=tree&direction=${row.id}`}>{row.code} — {row.name}</Link></dd>
        </div>)}
        {item.stages.map(stage => <div className="task-relation-pair" key={stage.id}>
          <dt>{t('structure.planStage')}</dt><dd><Link className="link"
            to={`/projects/${task.project_id}/plan?stage=${stage.id}#stage-${stage.id}`}>{stage.title}</Link></dd>
        </div>)}
      </dl>
      {canWrite && <div className="row wrap">
        <Button onClick={() => open('child')}>{t('structure.newChild')}</Button>
        <Button onClick={() => open('continuation')}>{t('structure.newContinuation')}</Button>
        <Button onClick={() => open('direction')}>{t('structure.newDirection')}</Button>
        <Button onClick={() => open('related')}>{t('structure.newRelated')}</Button>
        <Button onClick={() => open('link')}>{t('structure.addLink')}</Button>
        <Button onClick={() => open('move')}>{t('structure.move')}</Button>
      </div>}
      {created && <p role="status">{t('structure.created')} <Link to={`/tasks/${created.id}`}>#{created.number} {created.title}</Link></p>}
      {dialog === 'direction' && <DirectionDialog projectId={task.project_id} originTask={task.id}
        onClose={() => setDialog(undefined)} onSaved={() => void refreshStructure()} />}
      {dialog === 'related' && <Dialog open title={t('structure.newRelated')} onClose={() => setDialog(undefined)}>
        <div className="stack">{directionSelect}
          <Button onClick={() => setDialog('related-task')} disabled={!direction || direction === item.direction_id}>
            {t('board.newTask')}
          </Button>
        </div>
      </Dialog>}
      {(dialog === 'child' || dialog === 'continuation' || dialog === 'related-task') &&
        <TaskCreateDialog members={members} nameFor={nameFor} open target="idea" emptyInitialTeam
          onClose={() => setDialog(undefined)}
          onCreate={async payload => {
            const added = await client.createTask(task.project_id, {
              ...payload, direction_id: direction || null,
              ...(dialog === 'child' ? { parent_task_id: task.id } : {
                linked_task_id: task.id,
                link_kind: dialog === 'continuation' ? 'continuation' as const : 'related' as const,
              }),
            });
            return { task: added, planned: false, planError: null };
          }}
          onCreated={({ task: added }) => { setCreated(added); void refreshStructure(); }} />}
      {(dialog === 'move' || dialog === 'link') && <Dialog open onClose={() => setDialog(undefined)}
        title={t(dialog === 'move' ? 'structure.move' : 'structure.addLink')}>
        <form className="form" onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void change(() => dialog === 'move'
            ? client.moveTask(task, { direction_id: direction || null, parent_task_id: parent || null, move_subtree: moveSubtree })
            : client.changeTaskLink(task, target, kind));
        }}>
          {dialog === 'move' ? <>
            <label>{t('structure.direction')} {directionSelect}</label>
            <label>{t('structure.parent')} <select value={parent} onChange={event => setParent(event.target.value)}>
              <option value="">—</option>
              {data.tasks.filter(row => row.id !== task.id && !row.archived && (row.direction_id ?? '') === direction)
                .map(row => <option key={row.id} value={row.id}>#{row.number} {row.title}</option>)}
            </select></label>
            {children.length > 0 && direction !== (item.direction_id ?? '') &&
              <label><input type="checkbox" checked={moveSubtree} onChange={event => setMoveSubtree(event.target.checked)} />
                {t('structure.moveSubtree')}
              </label>}
          </> : <>
            <label>{t('task.tabLinks')} <select value={kind} onChange={event => setKind(event.target.value as TaskLinkKind)}>
              {(['related', 'continuation', 'dependency'] as const).map(value =>
                <option key={value} value={value}>{t(`structure.${value}`)}</option>)}
            </select></label>
            <label>{t('board.colTitle')} <select value={target} required onChange={event => setTarget(event.target.value)}>
              <option value="">—</option>
              {data.tasks.filter(row => row.id !== task.id && !row.archived).map((row: TaskStructureRow) =>
                <option value={row.id} key={row.id}>#{row.number} {row.title}</option>)}
            </select></label>
          </>}
          {actionError && <p role="alert">{actionError}</p>}
          <Button type="submit" variant="primary" disabled={busy}>{t('management.save')}</Button>
        </form>
      </Dialog>}
    </>}
    {actionError && !dialog && <p role="alert">{actionError}</p>}
  </section>;
}
