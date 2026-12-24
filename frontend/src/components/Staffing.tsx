import { useEffect, useState } from 'react';
import type { FunctionName, Priority, ProjectMember, Staffing, Task } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { describeApiError } from '../api/errors';
import { useI18n } from '../i18n';
import { useUnavailableColleagues } from '../app/colleagueStatus';
import './staffing.css';

export const functions = {manager: 'staff.manager', architect: 'staff.architect', coder: 'staff.coder', reviewer: 'staff.reviewer'} as const;
export const roles = Object.keys(functions) as FunctionName[];
export const priorities = {low:'staff.low', normal:'staff.normal', high:'staff.high', blocker:'staff.blocker'} as const satisfies Record<Priority, string>;
// participant_id → причина недоступности (отключённый или архивный коллега).
export type UnavailablePeople = ReadonlyMap<string, string>;
type People = {members: ProjectMember[]; nameFor: (id: string | null) => string; unavailable?: UnavailablePeople};

export function isPersonUnavailable(
  member: Pick<ProjectMember, 'participant_id'>,
  unavailable?: UnavailablePeople,
): boolean {
  return unavailable?.has(member.participant_id) === true;
}

function eligible(m: ProjectMember, unavailable?: UnavailablePeople) {
  return !m.archived && m.role !== 'viewer' && !isPersonUnavailable(m, unavailable);
}

export function suggest(members: ProjectMember[], complexity: number, previous: Staffing = {}, unavailable?: UnavailablePeople) {
  const result: Staffing = {};
  for (const role of roles) {
    if (role === 'reviewer' && complexity < 2) continue;
    if (role === 'architect' && complexity < 3) continue;
    // Недоступный коллега не предлагается автоматически.
    const candidate = members.find(m => eligible(m, unavailable) && m.functions?.includes(role)
      && (role !== 'reviewer' || m.participant_id !== result.coder));
    result[role] = role in previous ? previous[role] : candidate?.participant_id ?? null;
  }
  return result;
}

export function AssignmentTable({members, nameFor, unavailable, team, change}: People & {
  team: Staffing; change?: (next: Staffing) => void;
}) {
  const {t} = useI18n();
  return <table className="staffing"><thead><tr><th>{t('staff.role')}</th><th>{t('staff.person')}</th></tr></thead>
    <tbody>{roles.filter(role => role in team).map(role => {
      const current = team[role];
      const ordered = [...members].sort((a,b) => Number(!!b.functions?.includes(role)) - Number(!!a.functions?.includes(role)));
      const invalid = members.length > 0 && current && !members.some(m => m.participant_id === current && eligible(m, unavailable));
      return <tr key={role}><td>{t(functions[role])}</td><td>
        {change ? <select aria-label={t('staff.assignment') + ' — ' + t(functions[role])} value={current ?? ''}
          onChange={event => {
            const id = event.target.value || null;
            const next = {...team, [role]: id};
            if (role === 'coder' && next.reviewer === id) next.reviewer = null;
            change(next);
          }}>
          <option value="">{t('staff.empty')}</option>
          {current && !members.some(m => m.participant_id === current) &&
            <option disabled value={current}>{nameFor(current)} · {t('staff.noAccess')}</option>}
          {ordered.map(m => {
            // Отключённый и архивный коллега остаются в списке, но выбрать их нельзя.
            const blocked = unavailable?.get(m.participant_id);
            const reason = blocked ?? (!eligible(m, unavailable) ? t('staff.noAccess') : role === 'reviewer' && m.participant_id === team.coder ? t('staff.ownWork') : '');
            return <option key={m.participant_id} value={m.participant_id} disabled={!!reason}>
              {nameFor(m.participant_id)}{reason && ' · ' + reason}
            </option>;
          })}
        </select> : current ? nameFor(current) : t('staff.empty')}
        {invalid && <small className="chip chip-warn">{t('staff.replace')}</small>}
      </td></tr>;
    })}</tbody></table>;
}

export function TaskStaffing({task, nameFor, reload, projectRole}: Pick<People, 'nameFor'> & {task: Task; projectRole: string; reload: () => Promise<void>}) {
  const client = useApiClient();
  const {t} = useI18n();
  const unavailable = useUnavailableColleagues();
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [draft, setDraft] = useState<Staffing>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = task.state !== 'done' && !task.archived;
  const editable = active && (['owner','admin'].includes(projectRole) ||
    (projectRole === 'member' && ['idea','planned'].includes(task.state)));
  useEffect(() => {
    if (!active) return;
    let live = true;
    client.listProjectMembers(task.project_id).then(list => {
      if (live) setMembers(list);
    }).catch(err => { if (live) setError(describeApiError(err,t).message); });
    return () => { live = false; };
  }, [client, active, task.project_id, t]);
  async function save() {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      await client.changeTeam(task, draft);
      await reload();
      setDraft(undefined);
    } catch (err) { setError(describeApiError(err,t).message); }
    finally { setBusy(false); }
  }
  return <section className="card">
    <div className="row-head"><h3>{t('staff.taskTitle')} {task.complexity ?? 1}</h3>
      {editable && !draft && <button className="button" disabled={!members.length}
        onClick={() => setDraft(task.team ?? suggest(members, task.complexity ?? 1, {coder: task.assignee_participant_id}, unavailable))}>{t('staff.edit')}</button>}
    </div>
    {task.acceptance_criteria && <p>{t('task.criteria')} · {task.acceptance_criteria}</p>}
    {error && <p role="alert">{error}</p>}
    {active && !draft && task.team && roles.filter(role => Object.prototype.hasOwnProperty.call(task.team,role) && !task.team?.[role]).map(role =>
      <p className="chip chip-warn" key={role}>{t(functions[role])} · {t('staff.empty')}</p>)}
    <AssignmentTable members={members} nameFor={nameFor} unavailable={unavailable}
      team={draft ?? task.team ?? {coder: task.assignee_participant_id}} change={busy ? undefined : draft ? setDraft : undefined}/>
    <p className="muted">{t('staff.note')}</p>
    {task.complexity === 1 && active && <p className="hint">{t('staff.reviewNote')}</p>}
    {draft && <>
      {['in_progress','in_review'].includes(task.state) && <p>{t('staff.restart')}</p>}
      <div className="row"><button className="button primary" disabled={busy} onClick={() => void save()}>{t('common.save')}</button>
        <button className="button" disabled={busy} onClick={() => setDraft(undefined)}>{t('common.cancel')}</button></div>
    </>}
  </section>;
}
