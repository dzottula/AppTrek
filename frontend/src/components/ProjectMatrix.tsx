import {useEffect, useState} from 'react';
import {useApiClient} from '../auth/AuthProvider';
import type {FunctionName, ProjectMember} from '../api/types';
import {describeApiError} from '../api/errors';
import {useI18n} from '../i18n';
import {functions, roles} from './Staffing';

type Row = {role: FunctionName | ''; person: string};
const access: Record<string,'team.roleAdmin'|'team.roleMember'|'team.roleViewer'> = {admin:'team.roleAdmin', member:'team.roleMember', viewer:'team.roleViewer'};

/** Кандидат общей команды: подпись уже содержит имя, @handle и тип коллеги. */
export interface MatrixCandidate {id: string; label: string; disabled?: boolean}

function initial(members: ProjectMember[]): Row[] {
  return roles.flatMap(role => {
    const people = members.filter(m => m.functions?.includes(role));
    return people.length ? people.map(m => ({role, person:m.participant_id})) : [{role, person:''}];
  });
}

export function ProjectMatrix({members, projectId, name, editable, refresh, candidates, unavailable}: {
  candidates: MatrixCandidate[];
  // Причина, по которой участника нельзя назначать на функцию (отключён, в архиве).
  unavailable?: (participantId: string) => string | null;
  members: ProjectMember[]; projectId: string; name:(id:string)=>string; editable:boolean; refresh:()=>Promise<void>;
}) {
  const {t} = useI18n();
  const client = useApiClient();
  const [draft,setDraft] = useState<Row[]>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [addition,setAddition] = useState<{id:string; role:Row['role']; access:string}>();
  const [pending,setPending] = useState<{member: ProjectMember; role:string}>();
  const canAdd = !!addition && candidates.some(p => p.id === addition.id && !p.disabled);
  useEffect(() => {
    if (addition && !canAdd) setAddition(undefined);
  }, [addition, canAdd]);

  const rows = draft ?? initial(members);
  // Adding a new member is a separate transaction. Keep unsaved role changes intact.
  const unchanged = members.every(m => roles.every(role =>
    !!m.functions?.includes(role) === rows.some(r => r.person === m.participant_id && r.role === role)
  ));
  const owner = members.find(m => m.role === 'owner');
  const unassigned = members.filter(m => m !== owner && !rows.some(r => r.person === m.participant_id));
  function update(i:number, value:Partial<Row>) {
    setDraft(rows.map((r,j) => i === j ? {...r,...value} : r));
  }
  async function save() {
    if (!editable || (addition && !canAdd)) return;
    setBusy(true);
    setError('');
    try {
      if (addition) {
        await client.addProjectMember(projectId,addition.id,addition.access,{
          require_new:true, initial_function:addition.role || undefined,
        });
      } else if (pending) {
        const {member,role} = pending;
        await client.addProjectMember(projectId,member.participant_id,role,{
          expected_role:member.role, expected_functions:member.functions ?? [],
        });
      } else {
        const updated = members.map(m => ({...m, functions:roles.filter(role =>
          rows.some(r => r.person === m.participant_id && r.role === role))}));
        await client.setFunctions(projectId,members,updated);
      }
      setDraft(undefined);
      setAddition(undefined);
      setPending(undefined);
      await refresh();
    } catch (err) { setError(describeApiError(err,t).message); }
    finally { setBusy(false); }
  }
  function power(id:string,i:number) {
    const m = members.find(item => item.participant_id === id);
    if (!m) return '—';
    if (m.role === 'owner') return t('team.roleOwner') + ' 🔒';
    return <><select aria-label={t('staff.permissions') + ' ' + name(id) + ', ' + t('staff.row') + ' ' + (i+1)}
      disabled={!editable || !!draft || busy || !!pending || !!addition} value={pending?.member.participant_id === id ? pending.role : m.role}
      onChange={e => setPending({member:m, role:e.target.value})}>
      {Object.entries(access).map(([v,label]) => <option key={v} value={v}>{t(label)}</option>)}
    </select>{m.role === 'viewer' && <small>{t('staff.observer')}</small>}</>;
  }
  return <section className="card">
    <div className="row-head"><h2>{t('staff.matrix')}</h2>
      {editable && <a className="button" href="#add-member">{t('staff.new')}</a>}</div>
    <p className="muted">{t('staff.description')}</p>
    <div className="staffing-wrap"><table className="staffing" aria-label={t('staff.matrix')}>
      <thead><tr><th>{t('staff.role')}</th><th>{t('staff.person')}</th><th>{t('staff.permissions')}</th></tr></thead>
      <tbody>
        {owner && <tr><td>{t('team.roleOwner')}</td><td>{name(owner.participant_id)}</td><td>{t('team.roleOwner')} 🔒</td></tr>}
        {rows.map((row,i) => <tr key={i}>
          <td><select disabled={!editable || busy || !!pending || !!addition} value={row.role} aria-label={t('staff.role') + ', ' + t('staff.row') + ' '+(i+1)}
            onChange={e => update(i,{role:e.target.value as Row['role']})}>
            <option value="">—</option>
            {roles.map(role => <option key={role} value={role} disabled={!!row.person && rows.some((r,j) => i !== j && r.person === row.person && r.role === role)}>{t(functions[role])}</option>)}
          </select></td>
          <td><select disabled={!editable || busy || !!pending || !!addition} value={row.person} aria-label={t('staff.person') + ', ' + t('staff.row') + ' '+(i+1)}
            onChange={e => {
              const person = e.target.value;
              const candidate = candidates.find(p => p.id === person);
              if (candidate) {
                if (!candidate.disabled) setAddition({id:person,role:row.role,access:'member'});
              } else update(i,{person});
            }}>
            <option value="">—</option>
            {members.map(m => {
              // Недоступный коллег остаётся в списке, но выбрать его нельзя.
              const reason = unavailable?.(m.participant_id) ?? null;
              return <option key={m.participant_id} value={m.participant_id}
                disabled={!!reason || (!!row.role && rows.some((r,j) => j !== i && r.role === row.role && r.person === m.participant_id))}>
                {name(m.participant_id)}{reason ? ' · ' + reason : ''}
              </option>;
            })}
            {editable && unchanged && !row.person && !!candidates.length && <optgroup label={t('staff.catalog')}>
              {candidates.map(p => <option key={p.id} value={p.id} disabled={p.disabled}>{p.label}</option>)}
            </optgroup>}
          </select></td>
          <td>{power(row.person,i)}</td>
        </tr>)}
        {unassigned.map((m,i) => <tr key={m.participant_id}><td>—</td><td>{name(m.participant_id)}</td><td>{power(m.participant_id,i+rows.length)}</td></tr>)}
      </tbody>
    </table></div>
    {error && <p role="alert">{error}</p>}
    {addition && <div className="row wrap">
      <strong>{t('staff.add')} {name(addition.id)} {t('staff.toProject')}{addition.role ? ' · ' + t(functions[addition.role]) : ''}?</strong>
      <label className="field">{t('staff.initial')}
        <select value={addition.access} disabled={busy} onChange={e => setAddition({...addition,access:e.target.value})}>
          {Object.entries(access).map(([v,label]) => <option key={v} value={v}>{t(label)}</option>)}
        </select>
      </label>
      {addition.access === 'admin' && <p>{t('staff.adminWarning')}</p>}
    </div>}
    {pending && <p>{t('staff.change')} {name(pending.member.participant_id)} {t('staff.to')} «{t(access[pending.role])}» {t('staff.everywhere')}
      {pending.role === 'admin' && ' ' + t('staff.adminWarning')}</p>}
    <div className="row wrap">
      {editable && !pending && !addition && <button className="button" disabled={busy} onClick={() => setDraft([...rows,{role:'',person:''}])}>{t('staff.addRow')}</button>}
      {editable && (draft || pending || addition) && <>
        <button className="button primary" disabled={busy || (!!addition && !canAdd)} onClick={() => void save()}>{addition ? t('staff.addMember') : pending ? t('staff.confirm') : t('staff.save')}</button>
        <button className="button" disabled={busy} onClick={() => {setPending(undefined);setAddition(undefined);setDraft(undefined);setError('');}}>{t('common.cancel')}</button>
      </>}
      <small>{t('staff.count')} · {members.length}</small>
    </div>
  </section>;
}
