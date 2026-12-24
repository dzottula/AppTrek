import { ProjectMatrix } from '../components/ProjectMatrix';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import { useParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type {
  Colleague,
  Invitation,
  Participant,
  Project,
  ProjectMember,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { ProjectLead } from './ProjectLead';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import {
  Avatar,
  Badge,
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  ErrorState,
  FormField,
  LoadingState,
  SearchInput,
  Tabs,
} from '../shared/ui';
import {
  buildColleagueIndex,
  portraitForParticipant,
} from '../shared/ui/portraits';

const PROJECT_ROLE_LABEL: Record<string, TranslationKey> = {
  owner: 'team.roleOwner',
  admin: 'team.roleAdmin',
  member: 'team.roleMember',
  viewer: 'team.roleViewer',
};

const ASSIGNABLE_ROLES = ['admin', 'member', 'viewer'] as const;
const INVITABLE_ROLES = ['admin', 'member', 'viewer'] as const;
type KindFilter = 'all' | 'human' | 'ai';

function shortId(id: string): string {
  return id.slice(0, 8);
}

interface TeamRow {
  member: ProjectMember;
  participant: Participant | null;
}

export function ProjectTeam() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();

  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[] | null>(null);
  // Коллеги нужны только как контекст портретов участников; их отказ не
  // ломает страницу (инвариант «один коллега — один портрет», UX-01.1).
  const [colleagues, setColleagues] = useState<Colleague[]>([]);
  // Защита от гонок при смене проекта (CR-03).
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${id ?? ''}`;

  const [view, setView] = useState<'cards' | 'table'>('cards');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');

  const [newParticipantId, setNewParticipantId] = useState('');
  const [newRole, setNewRole] = useState<string>('member');
  const [adding, setAdding] = useState(false);
  const [manageError, setManageError] = useState<string | null>(null);

  const [removeTarget, setRemoveTarget] = useState<TeamRow | null>(null);
  const [removing, setRemoving] = useState(false);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<string>('member');
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [copied, setCopied] = useState(false);

  const canManage =
    project !== null && (project.role === 'owner' || project.role === 'admin');

  const loadProject = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'project');
    setProjectError(null);
    try {
      const loadedProject = await client.getProject(id);
      if (!isLive(scope, attempt, 'project')) {
        return;
      }
      setProject(loadedProject);
    } catch (err) {
      if (!isLive(scope, attempt, 'project')) {
        return;
      }
      setProject(null);
      setProjectError(describeApiError(err, t).message);
    }
  }, [client, id, t, enter, isLive, scope]);

  const loadMembers = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'members');
    setMembersError(null);
    try {
      const loaded = await client.listProjectMembers(id);
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setMembers(loaded);
    } catch (err) {
      if (!isLive(scope, attempt, 'members')) {
        return;
      }
      setMembers(null);
      setMembersError(describeApiError(err, t).message);
    }
  }, [client, id, t, enter, isLive, scope]);

  const loadParticipants = useCallback(async () => {
    // Каталог участников может быть закрыт правами (имена падают до коротких
    // ID); ошибка загрузки коллег оставляет пустой список — резервный хэш.
    const [participantsRes, colleaguesRes] = await Promise.allSettled([
      client.listParticipants(),
      client.listColleagues(),
    ]);
    setParticipants(
      participantsRes.status === 'fulfilled' ? participantsRes.value : null,
    );
    setColleagues(colleaguesRes.status === 'fulfilled' ? colleaguesRes.value : []);
  }, [client]);

  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setMembers(null);
    setParticipants(null);
    setManageError(null);
    setInviteError(null);
    setInvitation(null);
    setCopied(false);
    void (async () => {
      await Promise.all([loadProject(), loadMembers(), loadParticipants()]);
      setLoading(false);
    })();
  }, [id, loadProject, loadMembers, loadParticipants]);

  useEventReload(() => {
    void loadMembers();
    void loadParticipants();
  }, (event) => event.type.startsWith('project.'));

  const rows = useMemo<TeamRow[]>(() => {
    if (members === null) {
      return [];
    }
    return members.map((member) => ({
      member,
      participant:
        participants?.find((entry) => entry.id === member.participant_id) ?? null,
    }));
  }, [members, participants]);

  // Индекс строится один раз, а не на каждый рендер строки списка.
  const colleagueIndex = useMemo(() => buildColleagueIndex(colleagues), [colleagues]);

  const portraitOf = useCallback(
    (participant: Participant | null) =>
      participant
        ? portraitForParticipant(participant, colleagueIndex)
        : undefined,
    [colleagueIndex],
  );

  const nameOf = useCallback(
    (row: TeamRow) => row.participant?.display_name ?? shortId(row.member.participant_id),
    [],
  );

  const handleOf = useCallback(
    (row: TeamRow) => (row.participant ? `@${row.participant.handle}` : '—'),
    [],
  );

  const visibleRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (kindFilter !== 'all' && row.participant) {
        const isAi = row.participant.kind !== 'human';
        if ((kindFilter === 'ai') !== isAi) {
          return false;
        }
      }
      if (needle) {
        const haystack = `${nameOf(row)} ${handleOf(row)}`.toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
      }
      return true;
    });
  }, [rows, kindFilter, query, nameOf, handleOf]);

  const availableParticipants = useMemo(() => {
    if (participants === null || members === null) {
      return [];
    }
    const memberIds = new Set(members.map((member) => member.participant_id));
    return participants.filter(
      (participant) =>
        !memberIds.has(participant.id) && !participant.archived,
    );
  }, [participants, members]);

  const reloadAfterAction = useCallback(async () => {
    await Promise.all([loadProject(), loadMembers(), loadParticipants()]);
  }, [loadProject, loadMembers, loadParticipants]);

  async function onAddMember(event: FormEvent) {
    event.preventDefault();
    if (!id || !newParticipantId) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setAdding(true);
    setManageError(null);
    try {
      await client.addProjectMember(id, newParticipantId, newRole);
      if (!scopeMatches(scope)) {
        return;
      }
      setNewParticipantId('');
      await reloadAfterAction();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setManageError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setAdding(false);
      }
    }
  }

  async function onRemoveMember() {
    if (!id || !removeTarget) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setRemoving(true);
    setManageError(null);
    try {
      await client.removeProjectMember(id, removeTarget.member.participant_id);
      if (!scopeMatches(scope)) {
        return;
      }
      setRemoveTarget(null);
      await reloadAfterAction();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setManageError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setRemoving(false);
      }
    }
  }

  async function onInvite(event: FormEvent) {
    event.preventDefault();
    if (!id || !inviteEmail.trim()) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setInviting(true);
    setInviteError(null);
    setInvitation(null);
    setCopied(false);
    try {
      const created = await client.createInvitation({
        email: inviteEmail.trim(),
        project_id: id,
        role: inviteRole,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setInvitation(created);
      setInviteEmail('');
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setInviteError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setInviting(false);
      }
    }
  }

  function invitationLink(): string {
    return `${window.location.origin}/invitations/accept?id=${invitation?.id ?? ''}`;
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  if (!project) {
    return (
      <div className="stack">
        <h1>{t('pt.title')}</h1>
        <ErrorState
          description={projectError ?? t('po.projectDenied')}
          onRetry={() => void loadProject()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('pt.title')}</h1>
          <p className="muted">
            {project.name} · {t('pt.subtitle')}
          </p>
        </div>
      </div>
      {members && <ProjectLead key={project.id} project={project} rows={rows} refresh={loadProject}/>}
      {members && id && <ProjectMatrix key={id + JSON.stringify(members)} projectId={id}
        candidates={availableParticipants} members={members} name={pid => participants?.find(p => p.id === pid)?.display_name ?? shortId(pid)}
        editable={canManage && !project.archived} refresh={reloadAfterAction}/>}
      <div className="row-head">
        <h2>{t('staff.members')}</h2>
        <div className="tabs">
          <button
            type="button"
            className={view === 'cards' ? 'active' : ''}
            aria-pressed={view === 'cards'}
            onClick={() => setView('cards')}
          >
            {t('pt.cards')}
          </button>
          <button
            type="button"
            className={view === 'table' ? 'active' : ''}
            aria-pressed={view === 'table'}
            onClick={() => setView('table')}
          >
            {t('pt.table')}
          </button>
        </div>
      </div>

      <div className="row wrap">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('pt.search')}
          ariaLabel={t('pt.search')}
          clearLabel={t('common.close')}
        />
        {participants !== null ? (
          <Tabs
            tabs={[
              { id: 'all', label: t('pt.filterAll') },
              { id: 'human', label: t('pt.filterHumans') },
              { id: 'ai', label: t('pt.filterAi') },
            ]}
            active={kindFilter}
            onChange={(selected) => setKindFilter(selected as KindFilter)}
            ariaLabel={t('pt.colKind')}
          />
        ) : null}
      </div>

      {manageError ? <ErrorState description={manageError} /> : null}

      {membersError ? (
        <ErrorState
          description={membersError}
          onRetry={() => void loadMembers()}
          retryLabel={t('common.retry')}
        />
      ) : members === null ? (
        <LoadingState label={t('common.loading')} />
      ) : visibleRows.length === 0 ? (
        <EmptyState description={t('team.noMembers')} />
      ) : view === 'cards' ? (
        <ul className="project-grid" data-testid="team-cards">
          {visibleRows.map((row) => (
            <li className="project-card" key={row.member.participant_id}>
              <div className="project-card-head">
                <Avatar name={nameOf(row)} portrait={portraitOf(row.participant)} />
                <h3>{nameOf(row)}</h3>
              </div>
              <p className="muted project-description">{handleOf(row)}</p>
              <div className="chips">
                <Badge tone="accent">
                  {PROJECT_ROLE_LABEL[row.member.role]
                    ? t(PROJECT_ROLE_LABEL[row.member.role])
                    : row.member.role}
                </Badge>
                <span className="chip">
                  {row.participant
                    ? row.participant.kind === 'human'
                      ? t('pt.kindHuman')
                      : t('pt.kindAi')
                    : t('pt.kindUnknown')}
                </span>
                {row.member.archived ? (
                  <span className="chip chip-warn">{t('pt.archived')}</span>
                ) : null}
                {row.member.role === 'owner' ? (
                  <span className="chip">{t('team.ownerNote')}</span>
                ) : null}
              </div>
              {canManage && row.member.role !== 'owner' ? (
                <div className="project-card-foot">
                  <Button
                    variant="danger"
                    onClick={() => setRemoveTarget(row)}
                    disabled={row.member.archived}
                  >
                    {t('team.remove')}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <DataTable
          rows={visibleRows}
          getRowId={(row) => row.member.participant_id}
          ariaLabel={t('pt.title')}
          minWidth={640}
          emptyMessage={t('team.noMembers')}
          columns={[
            {
              key: 'name',
              header: t('pt.colName'),
              render: (row) => (
                <span className="row">
                  <Avatar
                    name={nameOf(row)}
                    size={30}
                    portrait={portraitOf(row.participant)}
                  />
                  {nameOf(row)}
                </span>
              ),
              sortValue: (row) => nameOf(row),
            },
            {
              key: 'handle',
              header: t('pt.colHandle'),
              render: (row) => handleOf(row),
              sortValue: (row) => handleOf(row),
            },
            {
              key: 'role',
              header: t('pt.colRole'),
              render: (row) =>
                PROJECT_ROLE_LABEL[row.member.role]
                  ? t(PROJECT_ROLE_LABEL[row.member.role])
                  : row.member.role,
              sortValue: (row) => row.member.role,
            },
            {
              key: 'kind',
              header: t('pt.colKind'),
              render: (row) =>
                row.participant
                  ? row.participant.kind === 'human'
                    ? t('pt.kindHuman')
                    : t('pt.kindAi')
                  : t('pt.kindUnknown'),
            },
            {
              key: 'status',
              header: t('tokens.colStatus'),
              render: (row) =>
                row.member.archived ? (
                  <span className="chip chip-warn">{t('pt.archived')}</span>
                ) : (
                  <span className="chip">{t('pset.active')}</span>
                ),
            },
          ]}
        />
      )}

      {participants === null ? (
        <p className="hint">{t('pt.participantsNote')}</p>
      ) : null}
      {!canManage ? <p className="hint">{t('team.adminOnly')}</p> : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        onConfirm={() => void onRemoveMember()}
        title={t('pt.removeTitle')}
        description={
          removeTarget
            ? `${nameOf(removeTarget)} ${t('pt.removeText')}`
            : t('pt.removeText')
        }
        confirmLabel={t('team.remove')}
        cancelLabel={t('common.cancel')}
        danger
        pending={removing}
      />

      {canManage ? (
        <>
          <section className="card" id="add-member">
            <h2>{t('team.addMember')}</h2>
            {participants === null ? (
              <p className="muted">{t('team.noParticipants')}</p>
            ) : availableParticipants.length === 0 ? (
              <p className="muted">{t('team.noParticipants')}</p>
            ) : (
              <form className="form" onSubmit={onAddMember}>
                <FormField label={t('team.participant')} htmlFor="team-add-participant">
                  <select
                    id="team-add-participant"
                    value={newParticipantId}
                    onChange={(event) => setNewParticipantId(event.target.value)}
                  >
                    <option value="">{t('team.selectParticipant')}</option>
                    {availableParticipants.map((participant) => (
                      <option key={participant.id} value={participant.id}>
                        {participant.display_name} (@{participant.handle})
                      </option>
                    ))}
                  </select>
                </FormField>
                <FormField label={t('team.role')} htmlFor="team-add-role">
                  <select
                    id="team-add-role"
                    value={newRole}
                    onChange={(event) => setNewRole(event.target.value)}
                  >
                    {ASSIGNABLE_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {t(PROJECT_ROLE_LABEL[role])}
                      </option>
                    ))}
                  </select>
                </FormField>
                <Button
                  type="submit"
                  variant="primary"
                  pending={adding}
                  disabled={!newParticipantId}
                >
                  {adding ? t('team.adding') : t('team.add')}
                </Button>
              </form>
            )}
          </section>

          <section className="card">
            <h2>{t('team.invite')}</h2>
            <form className="form" onSubmit={onInvite}>
              <FormField label={t('team.inviteEmail')} htmlFor="team-invite-email">
                <input
                  id="team-invite-email"
                  type="email"
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  required
                />
              </FormField>
              <FormField label={t('team.inviteRole')} htmlFor="team-invite-role">
                <select
                  id="team-invite-role"
                  value={inviteRole}
                  onChange={(event) => setInviteRole(event.target.value)}
                >
                  {INVITABLE_ROLES.map((role) => (
                    <option key={role} value={role}>
                      {t(PROJECT_ROLE_LABEL[role])}
                    </option>
                  ))}
                </select>
              </FormField>
              <Button type="submit" variant="primary" pending={inviting}>
                {inviting ? t('team.inviting') : t('team.sendInvite')}
              </Button>
            </form>
            {inviteError ? <ErrorState description={inviteError} /> : null}
            {invitation ? (
              <div className="notice" role="status">
                <div>{t('team.inviteLink')}</div>
                <code className="spec-body">{invitationLink()}</code>
                <div className="muted">{t('team.inviteLinkHint')}</div>
                <Button onClick={() => void copyText(invitationLink())}>
                  {copied ? t('team.copied') : t('team.copy')}
                </Button>
                <div>{t('team.inviteToken')}</div>
                <code className="spec-body" data-testid="invite-token">
                  {invitation.token}
                </code>
                <div className="muted">{t('team.inviteTokenHint')}</div>
                <Button onClick={() => void copyText(invitation.token)}>
                  {copied ? t('team.copied') : t('team.copyToken')}
                </Button>
              </div>
            ) : null}
          </section>
        </>
      ) : null}
    </div>
  );
}
