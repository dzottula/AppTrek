import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Direction, ProjectTaskStructure, TaskState } from '../api/types';
import { useAuth, useApiClient } from '../auth/AuthProvider';
import { useEventReload } from '../app/useEventReload';
import { useManagementUpdates } from '../realtime/EventStreamProvider';
import { useScopeGuard } from '../app/useScopeGuard';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Button, Dialog, EmptyState } from '../shared/ui';
import { priorities } from './Staffing';

export const TASK_STATE_LABEL: Record<TaskState, TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

export const NO_DIRECTION = 'none';
export const taskTreeUrl = (project: string, task: string) =>
  `/projects/${project}/board?view=tree&task=${task}`;

export function readPreference<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch {
    return fallback;
  }
}

export function savePreference(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage disabled */ }
}

export function useTaskStructure(projectId?: string) {
  const client = useApiClient();
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<{ projectId: string; data?: ProjectTaskStructure; error?: string }>();
  const { enter, isLive } = useScopeGuard();
  const scope = `task-structure:${projectId ?? ''}`;
  async function reload() {
    if (!projectId) return;
    const token = enter(scope);
    try {
      const data = await client.getTaskStructure(projectId);
      if (isLive(scope, token)) setLoaded({ projectId, data });
    } catch (error) {
      if (isLive(scope, token)) setLoaded(previous => ({
        projectId, data: previous?.projectId === projectId ? previous?.data : undefined,
        error: describeApiError(error, t).message,
      }));
    }
  }
  useEffect(() => { void reload(); }, [projectId, client]);
  useEventReload(() => void reload(), event => event.project_id === projectId && (
    /^(task|direction|assignment)\./.test(event.type)
  ));
  useManagementUpdates(projectId ?? '', () => void reload());
  useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [projectId, client]);
  return { data: loaded?.projectId === projectId ? loaded?.data : undefined,
    error: loaded?.projectId === projectId ? loaded?.error : undefined, reload };
}

interface TreeProps {
  projectId: string;
  rootLabel?: string;
  data: ProjectTaskStructure;
  visible?: ReadonlySet<string>;
  direction?: string;
  activeOnly?: boolean;
  reveal?: boolean;
  selected?: string | null;
  compact?: boolean;
  assigneeNames?: ReadonlyMap<string, string>;
  onFocus?: (direction: string) => void;
  onCreate?: (direction: string) => void;
  onEditDirection?: (direction: Direction) => void;
}

export function TaskTree({
  projectId, rootLabel, data, visible, direction, activeOnly, reveal, selected,
  compact = false, assigneeNames, onFocus, onCreate, onEditDirection,
}: TreeProps) {
  const { t } = useI18n();
  const participant = useAuth().session?.participant.id ?? '';
  const key = `apptrek.task-tree.${participant}.${projectId}.${compact ? 'plan' : 'board'}`;
  const [closed, setClosed] = useState<string[]>(() => readPreference(key, []));
  const selectedRef = useRef<HTMLAnchorElement>(null);
  const rows = useMemo(() => new Map(data.tasks.map(task => [task.id, task])), [data.tasks]);
  const { keep, forced } = useMemo(() => {
    const matches = data.tasks.filter(task => !task.archived && (!visible || visible.has(task.id)));
    const keep = new Set(matches.map(task => task.id));
    const forced = new Set<string>();
    for (const id of [...keep, ...(selected ? [selected] : [])]) {
      const path = new Set<string>();
      let task = rows.get(id);
      if (!task || (task.archived && id !== selected)) continue;
      if (reveal || id === selected) forced.add(task.direction_id ?? NO_DIRECTION);
      while (task && !path.has(task.id)) {
        path.add(task.id);
        keep.add(task.id);
        if (task.id !== id && (reveal || id === selected)) forced.add(task.id);
        task = task.parent_task_id ? rows.get(task.parent_task_id) : undefined;
      }
    }
    return { keep, forced };
  }, [data.tasks, visible, selected, reveal, rows]);
  const children = useMemo(() => {
    const result = new Map<string, ProjectTaskStructure['tasks']>();
    for (const task of data.tasks) {
      if (!keep.has(task.id)) continue;
      const parent = task.parent_task_id && keep.has(task.parent_task_id)
        ? task.parent_task_id : task.direction_id ?? NO_DIRECTION;
      const siblings = result.get(parent) ?? [];
      siblings.push(task);
      result.set(parent, siblings);
    }
    return result;
  }, [data.tasks, keep]);
  const selectedTask = selected ? rows.get(selected) : undefined;
  const path = [];
  if (selectedTask) {
    const seen = new Set<string>();
    let node: typeof selectedTask | undefined = selectedTask;
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      path.unshift(`#${node.number} ${node.title}`);
      node = node.parent_task_id ? rows.get(node.parent_task_id) : undefined;
    }
    const group = data.directions.find(item => item.id === selectedTask.direction_id);
    path.unshift(group ? `${group.code} — ${group.name}` : t('structure.none'));
    if (rootLabel) path.unshift(rootLabel);
  }
  useEffect(() => { selectedRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [selected, data]);
  function update(ids: string[]) {
    setClosed(ids);
    savePreference(key, ids);
  }
  function toggle(id: string) {
    update(closed.includes(id) ? closed.filter(item => item !== id) : [...closed, id]);
  }
  const groups = [
    ...data.directions.filter(item => !activeOnly || item.state === 'active' || selectedTask?.direction_id === item.id),
    { id: NO_DIRECTION, code: '', name: t('structure.none'), ...data.unassigned },
  ].filter(item => !direction || item.id === direction || (selectedTask && item.id === (selectedTask.direction_id ?? NO_DIRECTION)));
  function groupRows(id: string) {
    const pending = (children.get(id) ?? []).slice().reverse().map(task => ({ task, depth: 0 }));
    const nodes = [];
    const seen = new Set<string>();
    while (pending.length) {
      const node = pending.pop()!;
      if (seen.has(node.task.id)) continue;
      seen.add(node.task.id);
      nodes.push(node);
      if (closed.includes(node.task.id) && !forced.has(node.task.id)) continue;
      for (const item of (children.get(node.task.id) ?? []).slice().reverse()) {
        pending.push({ task: item, depth: node.depth + 1 });
      }
    }
    return nodes;
  }

  return <section className={compact ? 'task-tree task-tree-compact' : 'panel task-tree'}
    aria-label={t('structure.tree')}>
    {!compact && <div className="row wrap">
      {rootLabel && <strong>{rootLabel}</strong>}
      <Button onClick={() => update([])}>{t('structure.expand')}</Button>
      <Button onClick={() => update([...groups.map(item => item.id), ...children.keys()])}>{t('structure.collapse')}</Button>
    </div>}
    {path.length > 0 && <p className="muted task-tree-path">{path.join(' / ')}</p>}
    {groups.map(group => {
      const open = !closed.includes(group.id) || forced.has(group.id);
      const real = 'state' in group ? group : undefined;
      return <div key={group.id} className="task-tree-group">
        <div className="row wrap task-tree-group-head">
          <button type="button" className="link" aria-expanded={open} onClick={() => toggle(group.id)}>
            {open ? '▾' : '▸'} {group.code ? `${group.code} — ` : ''}{group.name}
          </button>
          {!compact && <>
            {real && <span className="chip">{t(`structure.${real.state}`)}</span>}
            <span className="muted" aria-label={t('structure.progress')}>{group.done}/{group.total}</span>
            <span className="muted">{t('board.column.inProgress')} {group.in_progress} · {t('structure.blocked')} {group.blocked}</span>
            {real && onFocus && <Button onClick={() => onFocus(group.id)}>{t('structure.focus')}</Button>}
            {onCreate && real?.state !== 'archived' && <Button onClick={() => onCreate(group.id)}>{t('board.newTask')}</Button>}
            {real && onEditDirection && <Button onClick={() => onEditDirection(real)}>{t('structure.editDirection')}</Button>}
          </>}
        </div>
        {open && <ul className="task-tree-rows">
          {groupRows(group.id).map(({ task, depth }) => {
            const descendants = children.get(task.id)?.length ?? 0;
            const expanded = !closed.includes(task.id) || forced.has(task.id);
            return <li key={task.id} className={task.id === selected ? 'task-tree-selected' : undefined}
              style={{ paddingInlineStart: `${Math.min(depth, compact ? 4 : 12) * 0.9}rem` }}>
              {descendants > 0 ? <button className="link task-tree-toggle" type="button"
                aria-label={`#${task.number} ${task.title}`} aria-expanded={expanded}
                onClick={() => toggle(task.id)}>{expanded ? '▾' : '▸'}</button>
                : <span className="task-tree-toggle" aria-hidden="true" />}
              <Link className="task-tree-title" ref={task.id === selected ? selectedRef : undefined}
                to={`/tasks/${task.id}`}>#{task.number} {task.title}</Link>
              <span className={`state-badge state-${task.state}`}>{t(TASK_STATE_LABEL[task.state])}</span>
              {task.blocked && <span className="chip">{t('structure.blocked')}</span>}
              {compact && assigneeNames && <small className="muted task-tree-details">
                <span>{t(priorities[task.priority ?? 'normal'])}</span>
                {' · '}
                <span>{t('staff.assignment')} · {task.assignee_participant_id
                  ? assigneeNames.get(task.assignee_participant_id) ?? task.assignee_participant_id.slice(0, 8)
                  : t('plan.unassigned')}</span>
              </small>}
              {!compact && onCreate && <Link className="link task-tree-actions"
                to={`/tasks/${task.id}?tab=links`} aria-label={`${t('task.tabLinks')} #${task.number}`}>⋯</Link>}
            </li>;
          })}
        </ul>}
      </div>;
    })}
    {keep.size === 0 && <EmptyState description={t('board.empty')} />}
  </section>;
}

export function DirectionDialog({ projectId, direction, originTask, onClose, onSaved }: {
  projectId: string; direction?: Direction; originTask?: string;
  onClose: () => void; onSaved: () => void;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const [code, setCode] = useState(direction?.code ?? '');
  const [name, setName] = useState(direction?.name ?? '');
  const [description, setDescription] = useState(direction?.description ?? '');
  const [state, setState] = useState(direction?.state ?? 'active');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const key = useRef<string | null>(null);
  return <Dialog open onClose={onClose} title={t(direction ? 'structure.editDirection' : 'structure.newDirection')}>
    <form className="form" onSubmit={async event => {
      event.preventDefault();
      if (pending) return;
      setPending(true);
      setError('');
      try {
        if (direction) {
          await client.updateDirection(projectId, direction.id, {
            expected_version: direction.version, name: name.trim(), description: description.trim() || null, state,
          });
        } else {
          key.current ??= globalThis.crypto?.randomUUID?.() ?? `direction-${Date.now()}-${Math.random()}`;
          await client.createDirection(projectId, {
            code: code.trim().toUpperCase(), name: name.trim(), description: description.trim() || null,
            origin_task_id: originTask,
          }, key.current);
        }
        onSaved();
        onClose();
      } catch (error) {
        setError(describeApiError(error, t).message);
      } finally {
        setPending(false);
      }
    }}>
      <label>{t('structure.code')} <input value={code} readOnly={!!direction} required maxLength={16}
        pattern="[A-Za-z][A-Za-z0-9_\\-]{0,15}" onChange={event => setCode(event.target.value)} /></label>
      <label>{t('structure.name')} <input value={name} required maxLength={200} onChange={event => setName(event.target.value)} /></label>
      <label>{t('structure.description')} <textarea value={description} maxLength={20000} onChange={event => setDescription(event.target.value)} /></label>
      {direction && <label>{t('staff.status')} <select value={state} onChange={event => setState(event.target.value as Direction['state'])}>
        {(['active', 'paused', 'archived'] as const).map(item => <option key={item} value={item}>{t(`structure.${item}`)}</option>)}
      </select></label>}
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="primary" disabled={pending || !name.trim()}>{t('management.save')}</Button>
    </form>
  </Dialog>;
}
