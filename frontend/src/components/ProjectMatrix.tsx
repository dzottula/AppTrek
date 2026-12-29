import { useRef, useState, type ReactNode } from 'react';
import { useApiClient } from '../auth/AuthProvider';
import type { FunctionName, MatrixMember, Project, ProjectMember, ProjectTeamUpdate } from '../api/types';
import { describeApiError } from '../api/errors';
import { useI18n, type TranslationKey } from '../i18n';
import { Avatar, Button, ConfirmDialog, Dialog, IconButton } from '../shared/ui';
import { IconClose } from '../shared/ui/icons';
import { functions } from './Staffing';
import './staffing.css';

const projectFunctions = ['architect', 'coder', 'reviewer'] as const;
type ProjectFunction = typeof projectFunctions[number];
type Role = ProjectFunction | 'lead' | 'advisor';
type Row = { id: string; role: Role | ''; person: string };
type Power = Exclude<MatrixMember['role'], 'owner'>;
type StageMember = (participantId: string, role: Power) => void;

const roleLabels = {
  ...functions, lead: 'staff.manager', advisor: 'management.advisor',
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
  const rows: Row[] = [{ id: 'lead', role: 'lead', person: project.management?.lead_id ?? project.lead_id ?? '' }];
  const advisor = project.management?.advisor_id;
  if (advisor) rows.push({ id: 'advisor', role: 'advisor', person: advisor });
  return rows.concat(projectFunctions.flatMap(role => members
    .filter(member => !archived.has(member.participant_id) && member.functions?.includes(role))
    .map(member => ({ id: role + ':' + member.participant_id, role, person: member.participant_id }))));
}

function selectedFunctions(rows: Row[], id: string, previous: FunctionName[]): FunctionName[] {
  const assigned = projectFunctions.filter(role => rows.some(row => row.role === role && row.person === id));
  // Existing task-staffing defaults survive edits to the project roles.
  const stored = previous.filter(role => role === 'manager' || assigned.includes(role));
  return [...stored, ...assigned.filter(role => !previous.includes(role))];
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
  const [replacement, setReplacement] = useState<{ rowId: string; old: string; next: string }>();
  const [removal, setRemoval] = useState<Row>();
  const nextRow = useRef(0);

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
  const roleOptions: readonly Role[] = canAssignManagement ? [...projectFunctions, 'advisor'] : projectFunctions;
  const owner = members.find(m => m.role === 'owner');
  const assigned = new Set(rows.map(row => row.person));
  const options = [...new Set([...Object.keys(powers), ...candidates.map(p => p.id)])]
    .filter(id => !archived.has(id));
  const unassigned = Object.keys(powers).filter(id =>
    id !== owner?.participant_id && !assigned.has(id) && !archived.has(id));

  const updatedMembers = Object.fromEntries(Object.entries(powers).map(([id, role]) => {
    const previous = base.expected[id]?.functions ?? [];
    return [id, { role, functions: archived.has(id) ? previous : selectedFunctions(rows, id, previous) }];
  }));
  const leadId = rows.find(row => row.role === 'lead')?.person || null;
  const advisorId = rows.find(row => row.role === 'advisor')?.person || null;
  const changed = leadId !== base.lead_id || advisorId !== base.advisor_id
    || Object.entries(updatedMembers).some(([id, member]) => {
      const previous = base.expected[id];
      return !previous || previous.role !== member.role || previous.functions.length !== member.functions.length
        || previous.functions.some((fn, i) => member.functions[i] !== fn);
    });

  function changePerson(rowId: string, person: string) {
    const row = rows.find(entry => entry.id === rowId);
    if (!row) return;
    updateRows(rows.map(entry => entry.id === rowId ? { ...entry, person } : entry), row.person, person);
  }

  function updateRows(updated: Row[], previous: string, person = '') {
    const nextPowers = { ...powers };
    if (previous && !base.expected[previous] && !working.added.includes(previous)
        && !updated.some(row => row.person === previous)) {
      delete nextPowers[previous];
    }
    if (person && !nextPowers[person]) nextPowers[person] = 'member';
    setDraft({ ...working, rows: updated, powers: nextPowers });
  }

  function stageMember(id: string, role: Power) {
    setDraft({ ...working, added: [...new Set([...working.added, id])], powers: { ...powers, [id]: role } });
    setAdding(false);
  }

  async function save() {
    if (!draft || !canEdit || !changed) return;
    setBusy(true);
    setError('');
    try {
      await client.saveProjectTeam(project.id, {
        ...base, members: updatedMembers, lead_id: leadId, advisor_id: advisorId,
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
            const canRemoveRow = editableRow && row.role !== 'lead';
            return <tr key={row.id}>
              <td>{management || !canEdit ? label : <select value={row.role}
                aria-label={t('staff.role') + ' ' + (index + 1)}
                onChange={event => setDraft({ ...working, rows: rows.map(entry => entry.id === row.id
                  ? { ...entry, role: event.target.value as Role } : entry) })}>
                <option value="" disabled>—</option>
                {roleOptions.map(role => <option key={role} value={role}
                  disabled={rows.some(entry => entry.id !== row.id && entry.role === role &&
                    (role === 'advisor' || (!!row.person && entry.person === row.person))) ||
                    (role === 'advisor' && !!row.person && row.person === leadId)}>
                  {t(roleLabels[role])}
                </option>)}
              </select>}</td>
              <td>{editableRow ? <div className="matrix-person">
                {row.person && <Avatar size={30} name={name(row.person)} portrait={portrait(row.person)} />}
                <select aria-label={t('staff.person') + ' — ' + label + ' ' + (index + 1)}
                  disabled={!row.role} value={row.person} onChange={event => {
                    const next = event.target.value;
                    if (row.person && next && row.person !== next) {
                      setReplacement({ rowId: row.id, old: row.person, next });
                    } else changePerson(row.id, next);
                  }}>
                  <option value="">—</option>
                  {row.person && !options.includes(row.person) && <option value={row.person} disabled>{name(row.person)}</option>}
                  {options.map(id => <option key={id} value={id}
                    disabled={!!unavailable(id) || !!candidates.find(p => p.id === id)?.disabled
                      || rows.some(entry => entry.id !== row.id && entry.person === id && (entry.role === row.role
                        || (management && (entry.role === 'lead' || entry.role === 'advisor'))))}>
                    {candidates.find(p => p.id === id)?.label ?? name(id)}
                  </option>)}
                </select>
              </div> : row.person ? person(row.person) : '—'}</td>
              <td><div className="matrix-permissions">
                {permissions(row.person, index)}
                {canRemoveRow && <IconButton className="matrix-remove" label={t('staff.removeRow') + ' · ' + (index + 1)}
                  onClick={() => setRemoval(row)}><IconClose /></IconButton>}
              </div></td>
            </tr>;
          })}
          {unassigned.map((id, i) => <tr key={id}><td>—</td><td>{person(id)}</td><td>{permissions(id, i + rows.length)}</td></tr>)}
        </tbody>
      </table>
    </div>
    {error && <p role="alert">{error}</p>}
    {editable && <div className="matrix-actions">
      <Button disabled={busy} onClick={() => setDraft({
        ...working, rows: [...rows, { id: 'draft-' + ++nextRow.current, role: '', person: '' }],
      })}>
        {t('staff.addRole')}
      </Button>
      <Button disabled={busy} onClick={() => setAdding(true)}>{t('staff.addColleague')}</Button>
      <Button className="matrix-save" variant="primary" pending={busy} disabled={!draft || !changed} onClick={() => void save()}>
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
        if (replacement) changePerson(replacement.rowId, replacement.next);
        setReplacement(undefined);
      }} />
    <ConfirmDialog open={!!removal} title={t('staff.removeRowTitle')}
      description={t('staff.removeRowText')}
      confirmLabel={t('staff.removeRow')} cancelLabel={t('common.cancel')}
      onClose={() => setRemoval(undefined)} onConfirm={() => {
        if (removal) updateRows(rows.filter(row => row.id !== removal.id), removal.person);
        setRemoval(undefined);
      }} />
  </section>;
}
