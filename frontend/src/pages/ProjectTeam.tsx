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
  ProjectColleagueCatalogEntry,
  ProjectMember,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { COLLEAGUE_STATUS_KEY, colleagueStatusLabel } from '../app/colleagueStatus';
import { ProjectLead } from './ProjectLead';
import { useI18n } from '../i18n';
import { ProjectManagement } from '../components/ProjectManagement';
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
  cx,
} from '../shared/ui';
import {
  portraitForColleague,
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
  // Коллега по явной связи с участником (colleague_id / participant_id).
  colleague: TeamColleague | null;
}

interface Candidate {
  participant: Participant;
  colleague: TeamColleague | null;
  label: string;
  disabled: boolean;
}

// Карточка коллеги в контексте страницы команды: глобальный список или узкая
// проекция проектного каталога (DOG-01.5 R2). Поля из ProjectColleagueCatalogEntry.
type TeamColleague = Pick<
  Colleague,
  'id' | 'name' | 'handle' | 'portrait_path' | 'kind' | 'status' | 'participant_id'
>;

function colleagueKindLabel(
  colleague: TeamColleague,
  t: (key: TranslationKey) => string,
): string {
  return colleague.kind === 'internal'
    ? t('pt.kindInternalColleague')
    : t('pt.kindExternalColleague');
}

function candidateLabel(
  participant: Participant,
  colleague: TeamColleague | null,
  blocked: string | null,
  t: (key: TranslationKey) => string,
): string {
  if (!colleague) {
    return blocked
      ? `${participant.display_name} (@${participant.handle}) — ${blocked}`
      : `${participant.display_name} (@${participant.handle})`;
  }
  const kind = colleagueKindLabel(colleague, t);
  return blocked
    ? `${colleague.name} (@${colleague.handle}) — ${kind} · ${blocked}`
    : `${colleague.name} (@${colleague.handle}) — ${kind}`;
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
  // Коллеги — контекст имён, портретов и доступности участников; их отказ не
  // ломает страницу (UX-01.1). null означает «неизвестно» (отказ загрузки),
  // пустой массив — «коллег нет».
  const [colleagues, setColleagues] = useState<TeamColleague[] | null>(null);
  const [colleaguesError, setColleaguesError] = useState<string | null>(null);
  // Отказ проектного каталога коллег — собственное состояние (DOG-01.5 Q5a):
  // успех глобальных запросов его не затирает, повтор обращается к каталогу
  // текущего проекта.
  const [catalogError, setCatalogError] = useState<string | null>(null);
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
    // ID); отказ загрузки коллег помечается ошибкой, а не подменяется
    // пустым списком — «коллег нет» и «статус неизвестен» — разные состояния.
    const [participantsRes, colleaguesRes] = await Promise.allSettled([
      client.listParticipants(),
      client.listColleagues(),
    ]);
    // Глобальный список коллег: собственное состояние ошибки.
    if (colleaguesRes.status === 'fulfilled') {
      setColleagues(colleaguesRes.value);
      setColleaguesError(null);
    } else {
      setColleagues(null);
      setColleaguesError(describeApiError(colleaguesRes.reason, t).message);
    }
    if (participantsRes.status === 'fulfilled') {
      setParticipants(participantsRes.value);
      setCatalogError(null);
      return;
    }
    // Глобальный каталог участников недоступен — владелец проекта без прав
    // instance-admin собирает команду через проектный каталог коллег
    // текущего проекта (DOG-01.5 Q5a). Ошибка каталога не теряется: она
    // попадает в отдельное состояние, успех глобальных запросов её не
    // затирает, а пустой успешный каталог остаётся отдельным состоянием.
    if (id) {
      try {
        const catalog: ProjectColleagueCatalogEntry[] =
          await client.listProjectColleagues(id);
        setParticipants(
          catalog.flatMap((entry) =>
            entry.participant_id
              ? [
                  {
                    id: entry.participant_id,
                    handle: entry.handle,
                    kind: 'ai',
                    display_name: entry.name,
                    archived: entry.status === 'archived',
                    colleague_id: entry.id,
                  },
                ]
              : [],
        ),
        );
        if (colleaguesRes.status === 'rejected') {
          // Глобальный список коллег недоступен — карточки берём из
          // проектного каталога.
          setColleagues(catalog);
        }
        setCatalogError(null);
        return;
      } catch (err) {
        setParticipants(null);
        setCatalogError(describeApiError(err, t).message);
        return;
      }
    }
    setParticipants(null);
    setCatalogError(null);
  }, [client, t, id]);

  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setMembers(null);
    setParticipants(null);
    setColleaguesError(null);
    setCatalogError(null);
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
    void loadProject();
  }, (event) => event.project_id === id && event.type.startsWith('project.'));

  // Индексы коллег строятся один раз, а не на каждый рендер строки списка.
  const colleagueById = useMemo(
    () => new Map((colleagues ?? []).map((colleague) => [colleague.id, colleague] as const)),
    [colleagues],
  );
  const colleagueByParticipantId = useMemo(
    () => new Map((colleagues ?? []).flatMap((colleague) =>
      colleague.participant_id ? [[colleague.participant_id, colleague] as const] : [])),
    [colleagues],
  );

  // Коллега участника — только по явной связи: colleague_id участника, а в
  // старом ответе без него — обратная связь colleague.participant_id. При
  // unknown-состоянии (colleagues === null) связь по colleague_id не
  // разрешима — неизвестность обрабатывается в candidates.
  const colleagueOf = useCallback(
    (participant: Participant | null): TeamColleague | null => {
      if (!participant) {
        return null;
      }
      if (participant.colleague_id !== undefined) {
        return participant.colleague_id === null
          ? null
          : (colleagueById.get(participant.colleague_id) ?? null);
      }
      return colleagueByParticipantId.get(participant.id) ?? null;
    },
    [colleagueById, colleagueByParticipantId],
  );

  const rows = useMemo<TeamRow[]>(() => {
    if (members === null) {
      return [];
    }
    return members.map((member) => {
      const participant =
        participants?.find((entry) => entry.id === member.participant_id) ?? null;
      return { member, participant, colleague: colleagueOf(participant) };
    });
  }, [members, participants, colleagueOf]);

  const portraitOf = useCallback(
    (row: TeamRow) =>
      row.colleague
        ? portraitForColleague(row.colleague)
        : row.participant
          ? portraitForParticipant(row.participant, colleagues ?? [])
          : undefined,
    [colleagues],
  );

  // Участник-коллега показывается именем и @handle коллеги, а не техническим
  // @ai_-handle участника.
  const nameOf = useCallback(
    (row: TeamRow) =>
      row.colleague?.name ??
      row.participant?.display_name ??
      shortId(row.member.participant_id),
    [],
  );

  const handleOf = useCallback(
    (row: TeamRow) =>
      row.colleague
        ? `@${row.colleague.handle}`
        : row.participant
          ? `@${row.participant.handle}`
          : '—',
    [],
  );

  const kindOf = useCallback(
    (row: TeamRow) =>
      row.colleague
        ? colleagueKindLabel(row.colleague, t)
        : row.participant
          ? row.participant.kind === 'human'
            ? t('pt.kindHuman')
            : t('pt.kindAi')
          : t('pt.kindUnknown'),
    [t],
  );

  // Статус доступности: у коллеги — активен / отключён / архивный,
  // у человека — активен / архивен.
  const statusOf = useCallback(
    (row: TeamRow): { label: string; warn: boolean } => {
      if (row.colleague) {
        return {
          label: colleagueStatusLabel(row.colleague.status, t),
          warn: row.colleague.status !== 'active',
        };
      }
      if (row.participant?.kind === 'human') {
        return row.member.archived || row.participant.archived
          ? { label: t('pt.statusArchivedHuman'), warn: true }
          : { label: t(COLLEAGUE_STATUS_KEY.active), warn: false };
      }
      return row.member.archived
        ? { label: t('pt.archived'), warn: true }
        : { label: t('pset.active'), warn: false };
    },
    [t],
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

  // Кандидаты — неархивные участники, не входящие в проект. Коллега
  // подписывается именем, @handle и типом; отключённый и архивный коллега
  // остаётся в списке недоступным для выбора, с причиной в подписи.
  const candidates = useMemo<Candidate[]>(() => {
    if (participants === null || members === null) {
      return [];
    }
    const memberIds = new Set(members.map((member) => member.participant_id));
    return participants
      .filter((participant) => !memberIds.has(participant.id) && !participant.archived)
      .map((participant) => {
        const colleague = colleagueOf(participant);
        // Явно связанный участник с неизвестным статусом недоступен: и при
        // отказе загрузки коллег, и при неполном успешном ответе, в котором
        // связанная карточка отсутствует (DOG-01.5 Q1a).
        const unknown =
          participant.colleague_id != null &&
          (colleagues === null || !colleagueById.has(participant.colleague_id));
        const blocked = unknown
          ? t('pt.colleagueStatusUnknown')
          : colleague && colleague.status !== 'active'
            ? colleagueStatusLabel(colleague.status, t)
            : null;
        return {
          participant,
          colleague,
          disabled: blocked !== null,
          label: candidateLabel(participant, colleague, blocked, t),
        };
      });
  }, [participants, members, colleagues, colleagueOf, t]);

  const selectedCandidate = candidates.find(
    (candidate) => candidate.participant.id === newParticipantId,
  );

  // Причина недоступности участника-коллеги для ролей и функций проекта.
  const unavailableReason = useCallback(
    (participantId: string): string | null => {
      const colleague = rows.find(
        (row) => row.member.participant_id === participantId,
      )?.colleague;
      return colleague && colleague.status !== 'active'
        ? colleagueStatusLabel(colleague.status, t)
        : null;
    },
    [rows, t],
  );

  // Имя участника для матрицы: коллега — по карточке коллеги.
  const personName = useCallback(
    (participantId: string) => {
      const participant =
        participants?.find((entry) => entry.id === participantId) ?? null;
      return (
        colleagueOf(participant)?.name ??
        participant?.display_name ??
        shortId(participantId)
      );
    },
    [participants, colleagueOf],
  );

  const reloadAfterAction = useCallback(async () => {
    await Promise.all([loadProject(), loadMembers(), loadParticipants()]);
  }, [loadProject, loadMembers, loadParticipants]);

  async function onAddMember(event: FormEvent) {
    event.preventDefault();
    // Недоступного коллега (отключён, в архиве) добавить нельзя.
    if (!id || !newParticipantId || !selectedCandidate || selectedCandidate.disabled) {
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
      {members && <ProjectManagement project={project} refresh={loadProject} />}
      {members && id && <ProjectMatrix key={id + JSON.stringify(members)} projectId={id}
        candidates={candidates.map(({participant, label, disabled}) => ({id: participant.id, label, disabled}))}
        members={members} name={personName}
        unavailable={unavailableReason}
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
          {visibleRows.map((row) => {
            const status = statusOf(row);
            return (
              <li className="project-card" key={row.member.participant_id}>
                <div className="project-card-head">
                  <Avatar name={nameOf(row)} portrait={portraitOf(row)} />
                  <h3>{nameOf(row)}</h3>
                </div>
                <p className="muted project-description">{handleOf(row)}</p>
                <div className="chips">
                  <Badge tone="accent">
                    {PROJECT_ROLE_LABEL[row.member.role]
                      ? t(PROJECT_ROLE_LABEL[row.member.role])
                      : row.member.role}
                  </Badge>
                  <span className="chip" data-testid="member-kind">
                    {kindOf(row)}
                  </span>
                  <span
                    className={cx('chip', status.warn && 'chip-warn')}
                    data-testid="member-status"
                  >
                    {status.label}
                  </span>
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
            );
          })}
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
                    portrait={portraitOf(row)}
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
              render: (row) => kindOf(row),
            },
            {
              key: 'status',
              header: t('tokens.colStatus'),
              render: (row) => {
                const status = statusOf(row);
                return (
                  <span className={cx('chip', status.warn && 'chip-warn')}>
                    {status.label}
                  </span>
                );
              },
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
            ? `${nameOf(removeTarget)} ${t('pt.removeText')}${
                removeTarget.colleague ? ` ${t('pt.removeColleagueNote')}` : ''
              }`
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
              <>
                <p className="muted">{t('team.noParticipants')}</p>
                {catalogError !== null || colleaguesError !== null ? (
                  <ErrorState
                    description={(catalogError ?? colleaguesError)!}
                    onRetry={() => void loadParticipants()}
                    retryLabel={t('common.retry')}
                  />
                ) : null}
              </>
            ) : (
              <>
                {/* DOG-01.5 Q1a: ошибка загрузки коллег (или проектного
                    каталога) показывается рядом с формой — доступные люди
                    остаются доступными для выбора. */}
                {catalogError !== null || colleaguesError !== null ? (
                  <ErrorState
                    description={(catalogError ?? colleaguesError)!}
                    onRetry={() => void loadParticipants()}
                    retryLabel={t('common.retry')}
                  />
                ) : null}
                {candidates.length === 0 ? (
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
                        {candidates.map((candidate) => (
                          <option
                            key={candidate.participant.id}
                            value={candidate.participant.id}
                            disabled={candidate.disabled}
                          >
                            {candidate.label}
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
                      disabled={!selectedCandidate || selectedCandidate.disabled}
                    >
                      {adding ? t('team.adding') : t('team.add')}
                    </Button>
                  </form>
                )}
              </>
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
