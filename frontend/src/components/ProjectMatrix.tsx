import { useState, type ReactNode } from 'react';
import { useApiClient } from '../auth/AuthProvider';
import type { FunctionName, MatrixMember, Project, ProjectMember, ProjectTeamUpdate } from '../api/types';
import { describeApiError } from '../api/errors';
import { useI18n, type TranslationKey } from '../i18n';
import { Avatar, Button, ConfirmDialog, Dialog } from '../shared/ui';
import { functions, roles } from './Staffing';
import './staffing.css';

type Role = FunctionName | 'lead' | 'advisor';
type Row = { role: Role | ''; person: string };
type Power = Exclude<MatrixMember['role'], 'owner'>;
type StageMember = (participantId: string, role: Power) => void;

const roleLabels = {
  ...functions, manager: 'staff.taskManager', lead: 'staff.manager', advisor: 'management.advisor',
} as const;
const access = {
  admin: 'team.roleAdmin', member: 'team.roleMember', viewer: 'team.roleViewer',
} as const satisfies Record<Power, TranslationKey>;

export interface MatrixCandidate { id: string; label: string; disabled?: boolean }

interface Props {
  project: Project;
  members: ProjectMember[];
  candidates: MatrixCandidate[];
  archived: ReadonlySet<string>;
  unavailable: (participantId: string) => string | null;
  name: (id: string) => string;
  portrait: (id: string) => string | undefined;
  editable: boolean;
  refresh: () => Promise<void>;
  addContent: (stage: StageMember) => ReactNode;
}

function snapshot(members: ProjectMember[]): Record<string, MatrixMember> {
  return Object.fromEntries(members.map(member => [member.participant_id, {
    role: member.role as MatrixMember['role'], functions: member.functions ?? [],
  }]));
}

function initialRows(project: Project, members: ProjectMember[], archived: ReadonlySet<string>): Row[] {
  return [
    { role: 'lead', person: project.management?.lead_id ?? project.lead_id ?? '' },
    { role: 'advisor', person: project.management?.advisor_id ?? '' },
    ...roles.flatMap(role => {
      const people = members.filter(m => !archived.has(m.participant_id) && m.functions?.includes(role));
      if (people.length) return people.map(m => ({ role, person: m.participant_id }));
      return role === 'manager' ? [] : [{ role, person: '' }];
    }),
  ];
}

type Draft = {
  rows: Row[];
  powers: Record<string, MatrixMember['role']>;
  added: string[];
  base: ProjectTeamUpdate;
};

export function ProjectMatrix({
  project, members, candidates, archived, unavailable, name, portrait, editable, refresh, addContent,
}: Props) {
  const { t } = useI18n();
  const client = useApiClient();
  const state = project.management;
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [replacement, setReplacement] = useState<{ index: number; old: string; next: string }>();

  const current = snapshot(members);
  const initial: Draft = {
    rows: initialRows(project, members, archived),
    added: [],
    powers: Object.fromEntries(members.map(m => [m.participant_id, m.role as MatrixMember['role']])),
    base: {
      expected: current, members: current, lead_id: state?.lead_id ?? project.lead_id ?? null,
      advisor_id: state?.advisor_id ?? null, lead_version: state?.lead_version ?? project.lead_version ?? 0,
      advisor_version: state?.advisor_version ?? 0, policy_version: state?.policy_version ?? 0,
    },
  };
  const working = draft ?? initial;
  const { rows, powers, base } = working;
  const canEdit = editable && !busy;
  const canAssignManagement = canEdit && project.role === 'owner' && !!state?.can_configure;
  const owner = members.find(m => m.role === 'owner');
  const assigned = new Set(rows.map(row => row.person));
  const options = [...new Set([...Object.keys(powers), ...candidates.map(p => p.id)])]
    .filter(id => !archived.has(id));
  const unassigned = Object.keys(powers).filter(id =>
    id !== owner?.participant_id && !assigned.has(id) && !archived.has(id));

  function changePerson(index: number, person: string) {
    const updated = rows.map((row, i) => i === index ? { ...row, person } : row);
    const previous = rows[index].person;
    const nextPowers = { ...powers };
    if (previous && !base.expected[previous] && !working.added.includes(previous)
        && !updated.some(row => row.person === previous)) {
      delete nextPowers[previous];
    }
    if (person && !nextPowers[person]) nextPowers[person] = 'member';
    setDraft({
      ...working,
      rows: updated,
      powers: nextPowers,
    });
  }

  function stageMember(id: string, role: Power) {
    setDraft({ ...working, added: [...new Set([...working.added, id])], powers: { ...powers, [id]: role } });
    setAdding(false);
  }

  async function save() {
    if (!draft || !canEdit) return;
    const pending = draft.rows.filter(row => row.person && !row.role);
    if (pending.length) {
      setError(t('staff.roleRequired'));
      return;
    }
    const updated = Object.fromEntries(Object.entries(powers).map(([id, role]) => [id, {
      role,
      functions: archived.has(id) ? base.expected[id]?.functions ?? [] : roles.filter(functionName =>
        rows.some(row => row.role === functionName && row.person === id)),
    }]));
    setBusy(true);
    setError('');
    try {
      await client.saveProjectTeam(project.id, {
        ...base, members: updated,
        lead_id: rows.find(row => row.role === 'lead')?.person || null,
        advisor_id: rows.find(row => row.role === 'advisor')?.person || null,
      });
      await refresh();
      setDraft(undefined);
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setBusy(false);
    }
  }

  function permissions(id: string, index: number) {
    const role = powers[id];
    if (!role) return '—';
    if (role === 'owner') return t('team.roleOwner');
    return <select aria-label={t('staff.permissions') + ' ' + name(id) + ' ' + (index + 1)}
      disabled={!canEdit || !!unavailable(id)} value={role}
      onChange={event => setDraft({ ...working, powers: { ...powers, [id]: event.target.value as Power } })}>
      {Object.entries(access).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
    </select>;
  }

  function person(id: string) {
    return <span className="matrix-person"><Avatar size={30} name={name(id)} portrait={portrait(id)} />{name(id)}</span>;
  }

  return <section className="card">
    <h2>{t('staff.matrix')}</h2>
    <div className="staffing-wrap">
      <table className="staffing team-matrix" aria-label={t('staff.matrix')}>
        <thead><tr><th>{t('staff.role')}</th><th>{t('staff.person')}</th><th>{t('staff.permissions')}</th></tr></thead>
        <tbody>
          {owner && <tr><td>{t('team.roleOwner')}</td><td>{person(owner.participant_id)}</td><td>{t('team.roleOwner')}</td></tr>}
          {rows.map((row, index) => {
            const management = row.role === 'lead' || row.role === 'advisor';
            const label = row.role ? t(roleLabels[row.role]) : t('staff.role');
            const editableRow = management ? canAssignManagement : canEdit;
            return <tr key={index}>
              <td>{management || !canEdit ? label : <select value={row.role}
                aria-label={t('staff.role') + ' ' + (index + 1)}
                onChange={event => setDraft({ ...working, rows: rows.map((entry, i) => i === index
                  ? { ...entry, role: event.target.value as Row['role'] } : entry) })}>
                <option value="">—</option>
                {roles.map(role => <option key={role} value={role}
                  disabled={!!row.person && rows.some((r, i) => i !== index && r.person === row.person && r.role === role)}>
                  {t(roleLabels[role])}
                </option>)}
              </select>}</td>
              <td>{editableRow ? <div className="matrix-person">
                {row.person && <Avatar size={30} name={name(row.person)} portrait={portrait(row.person)} />}
                <select aria-label={t('staff.person') + ' — ' + label + ' ' + (index + 1)}
                  disabled={!row.role} value={row.person} onChange={event => {
                    const next = event.target.value;
                    if (row.person && next && row.person !== next) {
                      setReplacement({ index, old: row.person, next });
                    } else changePerson(index, next);
                  }}>
                  <option value="">—</option>
                  {row.person && !options.includes(row.person) && <option value={row.person} disabled>{name(row.person)}</option>}
                  {options.map(id => <option key={id} value={id}
                    disabled={!!unavailable(id) || !!candidates.find(p => p.id === id)?.disabled
                      || rows.some((r, i) => i !== index && r.person === id && (r.role === row.role
                        || (management && (r.role === 'lead' || r.role === 'advisor'))))}>
                    {candidates.find(p => p.id === id)?.label ?? name(id)}
                  </option>)}
                </select>
              </div> : row.person ? person(row.person) : '—'}</td>
              <td>{permissions(row.person, index)}</td>
            </tr>;
          })}
          {unassigned.map((id, i) => <tr key={id}><td>—</td><td>{person(id)}</td><td>{permissions(id, i + rows.length)}</td></tr>)}
        </tbody>
      </table>
    </div>
    {error && <p role="alert">{error}</p>}
    {editable && <div className="matrix-actions">
      <Button disabled={busy} onClick={() => setDraft({ ...working, rows: [...rows, { role: '', person: '' }] })}>
        {t('staff.addRole')}
      </Button>
      <Button disabled={busy} onClick={() => setAdding(true)}>{t('staff.addColleague')}</Button>
      <Button className="matrix-save" variant="primary" pending={busy} disabled={!draft} onClick={() => void save()}>
        {t('common.save')}
      </Button>
    </div>}
    <Dialog open={adding} onClose={() => setAdding(false)} title={t('staff.addColleague')}>
      {adding ? addContent(stageMember) : null}
    </Dialog>
    <ConfirmDialog open={!!replacement} title={t('staff.replaceTitle')}
      description={replacement ? t('staff.replaceText').replace('{old}', name(replacement.old)).replace('{new}', name(replacement.next)) : ''}
      confirmLabel={t('staff.replaceConfirm')} cancelLabel={t('common.cancel')}
      onClose={() => setReplacement(undefined)} onConfirm={() => {
        if (replacement) changePerson(replacement.index, replacement.next);
        setReplacement(undefined);
      }} />
  </section>;
}
