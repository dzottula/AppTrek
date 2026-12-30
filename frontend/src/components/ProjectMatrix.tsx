import { useRef, useState, type ReactNode } from 'react';
import { useApiClient } from '../auth/AuthProvider';
import type { FunctionName, MatrixMember, Project, ProjectMember, ProjectTeamUpdate } from '../api/types';
import { describeApiError } from '../api/errors';
import { useI18n, type TranslationKey } from '../i18n';
import { Avatar, Button, ConfirmDialog, Dialog, IconButton } from '../shared/ui';
import { IconClose, IconPlus } from '../shared/ui/icons';
import { functions } from './Staffing';
import './staffing.css';

const projectFunctions = ['architect', 'coder', 'reviewer'] as const;
type ProjectFunction = typeof projectFunctions[number];
type Role = ProjectFunction | 'lead' | 'advisor';
type Row = { id: string; role: Role | ''; person: string; pendingPower?: Power };
type Power = Exclude<MatrixMember['role'], 'owner'>;
const inviteOption = '__invite__';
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
  inviteContent?: ReactNode;
  catalogFeedback?: ReactNode;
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
  base: ProjectTeamUpdate;
};

export function ProjectMatrix({
  project, members, candidates, archived, unavailable, name, portrait, editable, refresh, inviteContent, catalogFeedback,
}: Props) {
  const { t } = useI18n();
  const client = useApiClient();
  const state = project.management;
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inviting, setInviting] = useState(false);
  const [replacement, setReplacement] = useState<{ rowId: string; old: string; next: string }>();
  const [removal, setRemoval] = useState<Row>();
  const nextRow = useRef(0);

  const current = snapshot(members);
  const initial: Draft = {
    rows: initialRows(project, members, archived),
    powers: Object.fromEntries(members.map(m => [m.participant_id, m.role as MatrixMember['role']])),
    base: {
      expected: current, members: current, lead_id: state?.lead_id ?? project.lead_id ?? null,
      advisor_id: state?.advisor_id ?? null, lead_version: state?.lead_version ?? project.lead_version ?? 0,
      advisor_version: state?.advisor_version ?? 0, policy_version: state?.policy_version ?? 0,
    },
  };
  const working = draft ?? initial;
  const { rows: draftRows, powers, base } = working;
  const canEdit = editable && !busy;
  const canAssignManagement = canEdit && project.role === 'owner' && !!state?.can_configure;
  const roleOptions: readonly Role[] = canAssignManagement ? [...projectFunctions, 'advisor'] : projectFunctions;
  const owner = members.find(m => m.role === 'owner');
  const options = [...new Set([...Object.keys(powers), ...candidates.map(p => p.id)])]
    .filter(id => !archived.has(id));
  const inserted = draftRows.filter(row => row.id.startsWith('draft-'));
  const rows = draftRows;

  const updatedMembers = Object.fromEntries(Object.entries(powers).map(([id, role]) => {
    const previous = base.expected[id]?.functions ?? [];
    return [id, { role, functions: archived.has(id) ? previous : selectedFunctions(rows, id, previous) }];
  }));
  const leadId = rows.find(row => row.role === 'lead')?.person || null;
  const advisorId = rows.find(row => row.role === 'advisor')?.person || null;
  const modelFor = (id: string | null) => id
    ? members.find(member => member.participant_id === id)?.model?.name.trim()
    : undefined;
  const leadModel = modelFor(leadId);
  const sameModel = !!leadModel && leadModel === modelFor(advisorId);
  const changed = leadId !== base.lead_id || advisorId !== base.advisor_id
    || Object.entries(updatedMembers).some(([id, member]) => {
      const previous = base.expected[id];
      return !previous || previous.role !== member.role || previous.functions.length !== member.functions.length
        || previous.functions.some((fn, i) => member.functions[i] !== fn);
    });

  function newRow(role: Row['role'], person: string): Row {
    return { id: 'draft-' + ++nextRow.current, role, person };
  }

  function withUpdatedRow(row: Row) {
    return draftRows.some(entry => entry.id === row.id)
      ? draftRows.map(entry => entry.id === row.id ? row : entry)
      : [...draftRows, newRow(row.role, row.person)];
  }

  function changePerson(rowId: string, person: string) {
    const row = rows.find(entry => entry.id === rowId);
    if (!row) return;
    updateRows(withUpdatedRow({ ...row, person, pendingPower: undefined }), row.person, person, row.pendingPower);
  }

  function updateRows(updated: Row[], previous: string, person = '', pendingPower: Power = 'member') {
    const nextPowers = { ...powers };
    if (previous && !base.expected[previous] && !updated.some(row => row.person === previous)) {
      delete nextPowers[previous];
    }
    if (person && !nextPowers[person]) nextPowers[person] = pendingPower;
    setDraft({ ...working, rows: updated, powers: nextPowers });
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

  function permissions(row: Row, index: number) {
    const id = row.person;
    const role = id ? powers[id] : row.pendingPower ?? 'member';
    if (!role || (!id && row.role === 'lead')) return '—';
    if (role === 'owner') return t('team.roleOwner');
    return <select aria-label={t('staff.permissions') + ' ' + name(id) + ' ' + (index + 1)}
      disabled={!canEdit || !!unavailable(id)} value={role}
      onChange={event => {
        const power = event.target.value as Power;
        setDraft(id ? { ...working, powers: { ...powers, [id]: power } }
          : { ...working, rows: withUpdatedRow({ ...row, pendingPower: power }) });
      }}>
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
            const isInserted = row.id.startsWith('draft-');
            const canRemoveRow = editableRow && row.role !== 'lead' && (!!row.role || isInserted);
            return <tr key={row.id}>
              <td>{management || !canEdit ? label : <select value={row.role}
                aria-label={t('staff.role') + ' ' + (index + 1)}
                onChange={event => setDraft({
                  ...working, rows: withUpdatedRow({ ...row, role: event.target.value as Role }),
                })}>
                <option value="" disabled>—</option>
                {roleOptions.map(role => <option key={role} value={role}
                  disabled={rows.some(entry => entry.id !== row.id && entry.role === role &&
                    (role === 'advisor' || (!!row.person && entry.person === row.person)))}>
                  {t(roleLabels[role])}{role === 'advisor' && (rows.some(entry => entry.id !== row.id && entry.role === 'advisor')
                    ? ' · ' + t('staff.advisorOccupied')
                    : '')}
                </option>)}
              </select>}</td>
              <td>{editableRow ? <div className="matrix-person">
                {row.person && <Avatar size={30} name={name(row.person)} portrait={portrait(row.person)} />}
                <select aria-label={t('staff.person') + ' — ' + label + ' ' + (index + 1)}
                  value={row.person} onChange={event => {
                    const next = event.target.value;
                    if (next === inviteOption) {
                      setInviting(true);
                    } else if (row.person && next && row.person !== next) {
                      setReplacement({ rowId: row.id, old: row.person, next });
                    } else changePerson(row.id, next);
                  }}>
                  <option value="" disabled={!row.role && !!base.expected[row.person]}>—</option>
                  {row.person && !options.includes(row.person) && <option value={row.person} disabled>{name(row.person)}</option>}
                  {options.map(id => <option key={id} value={id}
                    disabled={!!unavailable(id) || !!candidates.find(p => p.id === id)?.disabled
                      || (!row.role && id === owner?.participant_id)
                      || (!!row.role && rows.some(entry => entry.id !== row.id && entry.person === id &&
                        entry.role === row.role))}>
                    {candidates.find(p => p.id === id)?.label ?? name(id)}
                  </option>)}
                  {inviteContent && isInserted && !row.person &&
                    <option value={inviteOption}>{t('staff.inviteOption')}</option>}
                </select>
              </div> : row.person ? person(row.person) : '—'}</td>
              <td><div className="matrix-permissions">
                {permissions(row, index)}
                {canRemoveRow && <IconButton className="matrix-remove" label={t('staff.removeRow') + ' · ' + (index + 1)}
                  onClick={() => setRemoval(row)}><IconClose /></IconButton>}
              </div></td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {sameModel && <p className="hint" role="status">{t('staff.sameManagementModel')}</p>}
    {error && <p role="alert">{error}</p>}
    {editable && <div className="matrix-actions">
      <IconButton label={t('staff.insertRow')} disabled={busy} onClick={() => setDraft({
        ...working, rows: [...draftRows, newRow('', '')],
      })}><IconPlus /></IconButton>
      <Button className="matrix-save" variant="primary" pending={busy} disabled={!draft || !changed} onClick={() => void save()}>
        {t('common.save')}
      </Button>
    </div>}
    {editable && inserted.length > 0 && catalogFeedback}
    <Dialog open={inviting} onClose={() => setInviting(false)} title={t('team.invite')}>
      {inviting ? inviteContent : null}
    </Dialog>
    <ConfirmDialog open={!!replacement} title={t('staff.replaceTitle')}
      description={replacement ? t(rows.find(row => row.id === replacement.rowId)?.role
        ? 'staff.replaceText' : 'staff.replaceRowText').replace('{old}', name(replacement.old)).replace('{new}', name(replacement.next)) : ''}
      confirmLabel={t('staff.replaceConfirm')} cancelLabel={t('common.cancel')}
      onClose={() => setReplacement(undefined)} onConfirm={() => {
        if (replacement) changePerson(replacement.rowId, replacement.next);
        setReplacement(undefined);
      }} />
    <ConfirmDialog open={!!removal} title={t('staff.removeRowTitle')}
      description={t('staff.removeRowText')}
      confirmLabel={t('staff.removeRow')} cancelLabel={t('common.cancel')}
      onClose={() => setRemoval(undefined)} onConfirm={() => {
        if (removal) updateRows(draftRows.filter(row => row.id !== removal.id), removal.person);
        setRemoval(undefined);
      }} />
  </section>;
}
