import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type {
  Colleague,
  ColleagueRole,
  ModelConfig,
  Participant,
  ProjectMember,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useProjects } from '../app/ProjectsProvider';
import {
  generatePersona,
  type GeneratedPersona,
  type PersonaGender,
} from '../app/personaGenerator';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  Avatar,
  Badge,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  FormField,
  LoadingState,
  SearchInput,
  Tabs,
} from '../shared/ui';

type TeamTab = 'all' | 'human' | 'ai' | 'archive';
type TeamView = 'cards' | 'table';

interface ProjectAssignment {
  projectId: string;
  role: string;
}

type TeamRow =
  | { kind: 'colleague'; colleague: Colleague }
  | { kind: 'person'; participant: Participant };

// Обычная роль коллеги: профессия, не правовая роль. Системный секретарь
// (Даша) создаётся отдельным разрешённым сценарием и в обычной форме
// не предлагается (CR-05).
const ROLES: ColleagueRole[] = ['developer', 'reviewer'];

const COLLEAGUE_ROLE: Record<ColleagueRole, TranslationKey> = {
  system_secretary: 'colleagues.role.system_secretary',
  developer: 'colleagues.role.developer',
  reviewer: 'colleagues.role.reviewer',
};

const PROJECT_ROLE_LABEL: Record<string, TranslationKey> = {
  owner: 'team.roleOwner',
  admin: 'team.roleAdmin',
  member: 'team.roleMember',
  viewer: 'team.roleViewer',
};

function roleLabel(role: string, t: (key: TranslationKey) => string): string {
  return PROJECT_ROLE_LABEL[role] ? t(PROJECT_ROLE_LABEL[role]) : role;
}

function personaText(legend: string, traits: string, t: (key: TranslationKey) => string): string {
  return `${t('tg.legendLabel')}: ${legend.trim()}\n\n${t('tg.traits')}: ${traits.trim()}`;
}

function shortPersona(text: string | null | undefined): string {
  if (!text) {
    return '';
  }
  const firstLine = text.split('\n').find((line) => line.trim()) ?? '';
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
}

interface PersonaFormState {
  name: string;
  handle: string;
  gender: PersonaGender;
  role: ColleagueRole;
  legend: string;
  traits: string;
  modelConfigId: string;
  temperature: string;
  maxTokens: string;
}

function formFromPersona(
  persona: GeneratedPersona,
  modelConfigId: string,
): PersonaFormState {
  return {
    name: persona.name,
    handle: persona.handle,
    gender: persona.gender,
    role: persona.role,
    legend: persona.legend,
    traits: persona.traits,
    modelConfigId,
    temperature: '0.7',
    maxTokens: '1024',
  };
}

export function Team() {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const navigate = useNavigate();
  const { projects } = useProjects();

  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);
  const [colleaguesError, setColleaguesError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[] | null>(null);
  const [participantsDenied, setParticipantsDenied] = useState(false);
  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  const [configsError, setConfigsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reloadRef = useRef(0);

  const [projectMembers, setProjectMembers] = useState<
    Record<string, ProjectMember[]>
  >({});
  const [membersPartial, setMembersPartial] = useState(false);

  const [tab, setTab] = useState<TeamTab>('all');
  const [view, setView] = useState<TeamView>('cards');
  const [query, setQuery] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState<PersonaFormState | null>(null);
  const [genderNote, setGenderNote] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const isAdmin = useMemo(
    () =>
      (session?.memberships ?? []).some(
        (membership) =>
          membership.scope_kind === 'instance' && membership.role === 'admin',
      ),
    [session?.memberships],
  );

  const load = useCallback(async () => {
    const attempt = ++reloadRef.current;
    setColleaguesError(null);
    setParticipantsDenied(false);
    const settled = await Promise.allSettled([
      client.listColleagues(),
      client.listParticipants(),
      client.listModelConfigs(),
    ]);
    if (reloadRef.current !== attempt) {
      return;
    }
    const [colleaguesRes, participantsRes, configsRes] = settled;
    if (colleaguesRes.status === 'fulfilled') {
      setColleagues(colleaguesRes.value);
    } else {
      setColleagues(null);
      setColleaguesError(describeApiError(colleaguesRes.reason, t).message);
    }
    if (participantsRes.status === 'fulfilled') {
      setParticipants(participantsRes.value);
    } else {
      setParticipants(null);
      setParticipantsDenied(true);
    }
    if (configsRes.status === 'fulfilled') {
      setConfigs(configsRes.value);
      setConfigsError(null);
    } else {
      setConfigs(null);
      setConfigsError(describeApiError(configsRes.reason, t).message);
    }
    setLoading(false);
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Членство в доступных проектах: имена проектов и роли для колонки «Проекты».
  // Частичный отказ по проекту не превращает остальные значения в ноль.
  useEffect(() => {
    let active = true;
    setProjectMembers({});
    setMembersPartial(false);
    if (projects.length === 0) {
      return;
    }
    void (async () => {
      const settled = await Promise.allSettled(
        projects.map((project) => client.listProjectMembers(project.id)),
      );
      if (!active) {
        return;
      }
      const map: Record<string, ProjectMember[]> = {};
      let failed = false;
      settled.forEach((entry, index) => {
        if (entry.status === 'fulfilled') {
          map[projects[index].id] = entry.value;
        } else {
          failed = true;
        }
      });
      setProjectMembers(map);
      setMembersPartial(failed);
    })();
    return () => {
      active = false;
    };
  }, [client, projects]);

  const assignments = useMemo(() => {
    const map = new Map<string, ProjectAssignment[]>();
    Object.entries(projectMembers).forEach(([projectId, members]) => {
      members.forEach((member) => {
        const list = map.get(member.participant_id) ?? [];
        list.push({ projectId, role: member.role });
        map.set(member.participant_id, list);
      });
    });
    return map;
  }, [projectMembers]);

  const projectName = useCallback(
    (projectId: string) =>
      projects.find((project) => project.id === projectId)?.name ?? null,
    [projects],
  );

  const rows = useMemo<TeamRow[]>(() => {
    const result: TeamRow[] = [];
    (colleagues ?? []).forEach((colleague) =>
      result.push({ kind: 'colleague', colleague }),
    );
    (participants ?? []).forEach((participant) =>
      result.push({ kind: 'person', participant }),
    );
    return result;
  }, [colleagues, participants]);

  const visibleRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (tab === 'human') {
        if (row.kind !== 'person' || row.participant.kind !== 'human' || row.participant.archived) {
          return false;
        }
      } else if (tab === 'ai') {
        if (row.kind !== 'colleague') {
          return false;
        }
      } else if (tab === 'archive') {
        const archived =
          row.kind === 'colleague'
            ? row.colleague.status === 'disabled'
            : row.participant.archived;
        if (!archived) {
          return false;
        }
      }
      if (!needle) {
        return true;
      }
      const haystack =
        row.kind === 'colleague'
          ? `${row.colleague.name} ${row.colleague.handle} ${t(COLLEAGUE_ROLE[row.colleague.role])}`
          : `${row.participant.display_name} ${row.participant.handle}`;
      return haystack.toLowerCase().includes(needle);
    });
  }, [rows, tab, query, t]);

  const nameOf = useCallback(
    (row: TeamRow) =>
      row.kind === 'colleague' ? row.colleague.name : row.participant.display_name,
    [],
  );

  const handleOf = useCallback(
    (row: TeamRow) =>
      row.kind === 'colleague' ? `@${row.colleague.handle}` : `@${row.participant.handle}`,
    [],
  );

  const roleOf = useCallback(
    (row: TeamRow) =>
      row.kind === 'colleague'
        ? t(COLLEAGUE_ROLE[row.colleague.role])
        : row.participant.kind === 'human'
          ? t('pt.kindHuman')
          : t('pt.kindAi'),
    [t],
  );

  const statusOf = useCallback(
    (row: TeamRow) => {
      if (row.kind === 'colleague') {
        return row.colleague.status === 'active'
          ? t('cp.statusActive')
          : t('cp.statusDisabled');
      }
      return row.participant.archived ? t('pt.archived') : t('pset.active');
    },
    [t],
  );

  const rowProjects = useCallback(
    (row: TeamRow): ProjectAssignment[] | null =>
      assignments.get(
        row.kind === 'colleague' ? row.colleague.id : row.participant.id,
      ) ?? null,
    [assignments],
  );

  const openColleague = useCallback(
    (colleagueId: string) => navigate(`/colleagues/${colleagueId}`),
    [navigate],
  );

  const takenHandles = useMemo(() => {
    const handles = new Set<string>();
    (colleagues ?? []).forEach((colleague) => handles.add(colleague.handle));
    (participants ?? []).forEach((participant) => handles.add(participant.handle));
    return handles;
  }, [colleagues, participants]);

  const startCreate = useCallback(() => {
    setCreateError(null);
    setGenderNote(false);
    setForm(formFromPersona(generatePersona(takenHandles), configs?.[0]?.id ?? ''));
    setCreateOpen(true);
  }, [configs, takenHandles]);

  // Повторная генерация сохраняет выбранный род: имя не меняет пол (CR-05).
  const regenerate = useCallback(() => {
    setForm((current) => {
      if (!current) {
        return current;
      }
      const persona = generatePersona(
        (() => {
          const handles = new Set(takenHandles);
          handles.delete(current.handle);
          return handles;
        })(),
        current.gender,
      );
      return {
        ...current,
        name: persona.name,
        handle: persona.handle,
        legend: persona.legend,
        traits: persona.traits,
      };
    });
    setGenderNote(false);
  }, [takenHandles]);

  const applyGender = useCallback((gender: PersonaGender) => {
    setForm((current) => (current ? { ...current, gender } : current));
    setGenderNote(true);
  }, []);

  const regenerateForGender = regenerate;

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (!form || !form.modelConfigId) {
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await client.createColleague({
        name: form.name.trim(),
        handle: form.handle.trim(),
        role: form.role,
        persona_text: personaText(form.legend, form.traits, t),
        model_config_id: form.modelConfigId,
        temperature: Number(form.temperature) || 0.7,
        max_tokens: Math.max(1, Math.trunc(Number(form.maxTokens) || 1024)),
      });
      setCreateOpen(false);
      setForm(null);
      await load();
      navigate(`/colleagues/${created.id}`);
    } catch (err) {
      setCreateError(describeApiError(err, t).message);
    } finally {
      setCreating(false);
    }
  }

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  const tableColumns = [
    {
      key: 'name',
      header: t('tg.colName'),
      render: (row: TeamRow) => (
        <span className="row">
          <Avatar name={nameOf(row)} size={30} />
          {nameOf(row)}
        </span>
      ),
      sortValue: (row: TeamRow) => nameOf(row),
    },
    {
      key: 'handle',
      header: t('tg.colHandle'),
      render: (row: TeamRow) => handleOf(row),
      sortValue: (row: TeamRow) => handleOf(row),
    },
    {
      key: 'role',
      header: t('tg.colRole'),
      render: (row: TeamRow) => roleOf(row),
      sortValue: (row: TeamRow) => roleOf(row),
    },
    {
      key: 'kind',
      header: t('tg.colKind'),
      render: (row: TeamRow) =>
        row.kind === 'colleague' ? t('pt.kindAi') : t('pt.kindHuman'),
    },
    {
      key: 'status',
      header: t('tg.colStatus'),
      render: (row: TeamRow) => statusOf(row),
    },
    {
      key: 'projects',
      header: t('tg.colProjects'),
      render: (row: TeamRow) => {
        const list = rowProjects(row);
        if (!list || list.length === 0) {
          return t('tg.projectsNone');
        }
        return list
          .map(
            (item) =>
              `${projectName(item.projectId) ?? item.projectId.slice(0, 8)} — ${roleLabel(item.role, t)}`,
          )
          .join('; ');
      },
    },
  ];

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('tg.title')}</h1>
          <p className="muted">{t('tg.subtitle')}</p>
        </div>
        <div className="tabs" aria-label={t('tg.cards')}>
          <button
            type="button"
            className={view === 'cards' ? 'active' : ''}
            aria-pressed={view === 'cards'}
            onClick={() => setView('cards')}
          >
            {t('tg.cards')}
          </button>
          <button
            type="button"
            className={view === 'table' ? 'active' : ''}
            aria-pressed={view === 'table'}
            onClick={() => setView('table')}
          >
            {t('tg.table')}
          </button>
        </div>
      </div>

      {isAdmin ? (
        configsError ? (
          <p className="error-banner" role="alert">
            {configsError}
          </p>
        ) : configs !== null && configs.length === 0 ? (
          <div className="notice" role="status" data-testid="tg-no-models">
            {t('tg.noModels')}
          </div>
        ) : (
          <div className="row-head">
            <span />
            <Button variant="primary" onClick={startCreate}>
              {t('tg.createAi')}
            </Button>
          </div>
        )
      ) : (
        <p className="hint">{t('tg.createAiDenied')}</p>
      )}

      <div className="row wrap">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('tg.search')}
          ariaLabel={t('tg.search')}
          clearLabel={t('common.close')}
        />
        <Tabs
          tabs={[
            { id: 'all', label: t('tg.tabAll') },
            { id: 'human', label: t('tg.tabHumans') },
            { id: 'ai', label: t('tg.tabAi') },
            { id: 'archive', label: t('tg.tabArchive') },
          ]}
          active={tab}
          onChange={(id) => setTab(id as TeamTab)}
          ariaLabel={t('tg.title')}
        />
      </div>

      {participantsDenied ? (
        <div className="notice" role="status">
          {t('tg.participantsDenied')}
        </div>
      ) : null}
      {colleaguesError ? (
        <p className="error-banner" role="alert">
          {colleaguesError}
        </p>
      ) : null}
      {membersPartial ? <p className="hint">{t('gs.partialNote')}</p> : null}

      {colleagues === null && participants === null ? (
        <EmptyState description={t('tg.loadError')} />
      ) : visibleRows.length === 0 ? (
        <EmptyState description={t('tg.emptyFiltered')} />
      ) : view === 'cards' ? (
        <ul className="project-grid" data-testid="team-cards">
          {visibleRows.map((row) => {
            const list = rowProjects(row);
            return (
              <li
                className={row.kind === 'colleague' ? 'project-card clickable' : 'project-card'}
                key={
                  row.kind === 'colleague' ? row.colleague.id : row.participant.id
                }
                {...(row.kind === 'colleague'
                  ? {
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': `${t('tg.openProfile')}: ${row.colleague.name}`,
                      onClick: () => openColleague(row.colleague.id),
                      onKeyDown: (event: ReactKeyboardEvent) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          openColleague(row.colleague.id);
                        }
                      },
                    }
                  : {})}
              >
                <div className="project-card-head">
                  <Avatar name={nameOf(row)} />
                  <h3>
                    {nameOf(row)}
                    {row.kind === 'colleague' ? (
                      <span className="muted"> {handleOf(row)}</span>
                    ) : null}
                  </h3>
                </div>
                {row.kind === 'colleague' ? (
                  <>
                    <p className="muted project-description">
                      {shortPersona(row.colleague.revision?.persona_text)}
                    </p>
                    <div className="chips">
                      <Badge tone="accent">{t(COLLEAGUE_ROLE[row.colleague.role])}</Badge>
                      <span className="chip">
                        {row.colleague.status === 'active'
                          ? t('cp.statusActive')
                          : t('cp.statusDisabled')}
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="muted project-description">{handleOf(row)}</p>
                    <div className="chips">
                      <span className="chip">
                        {row.participant.kind === 'human'
                          ? t('pt.kindHuman')
                          : t('pt.kindAi')}
                      </span>
                      {row.participant.archived ? (
                        <span className="chip chip-warn">{t('pt.archived')}</span>
                      ) : null}
                    </div>
                  </>
                )}
                <div className="chips" data-testid="row-projects">
                  {list && list.length > 0 ? (
                    list.map((item) => (
                      <span className="chip" key={`${row.kind}-${item.projectId}`}>
                        <Link
                          className="link"
                          to={`/projects/${item.projectId}/team`}
                        >
                          {projectName(item.projectId) ?? item.projectId.slice(0, 8)}
                        </Link>{' '}
                        · {roleLabel(item.role, t)}
                      </span>
                    ))
                  ) : (
                    <span className="chip">{t('tg.projectsNone')}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <DataTable
          rows={visibleRows}
          getRowId={(row) =>
            row.kind === 'colleague' ? row.colleague.id : row.participant.id
          }
          ariaLabel={t('tg.title')}
          minWidth={720}
          emptyMessage={t('tg.emptyFiltered')}
          onRowClick={(row) => {
            if (row.kind === 'colleague') {
              openColleague(row.colleague.id);
            }
          }}
          columns={tableColumns}
        />
      )}

      <Dialog
        open={createOpen && form !== null}
        onClose={() => {
          setCreateOpen(false);
          setForm(null);
        }}
        title={t('tg.createTitle')}
      >
        {form ? (
          <form className="form" onSubmit={onCreate}>
            <p className="muted">{t('tg.portraitsNote')}</p>
            <div className="row">
              <Avatar name={form.name || '?'} size={76} />
              <Button onClick={regenerate}>{t('tg.regenerate')}</Button>
            </div>
            <ErrorBanner message={createError} />
            <FormField label={t('colleagues.name')} htmlFor="tg-name">
              <input
                id="tg-name"
                value={form.name}
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
                maxLength={200}
                required
              />
            </FormField>
            <FormField label={t('colleagues.handle')} htmlFor="tg-handle">
              <input
                id="tg-handle"
                value={form.handle}
                onChange={(event) =>
                  setForm({ ...form, handle: event.target.value })
                }
                pattern="[a-z0-9_.-]{3,32}"
                required
              />
            </FormField>
            <FormField label={t('tg.gender')} htmlFor="tg-gender">
              <select
                id="tg-gender"
                value={form.gender}
                onChange={(event) =>
                  applyGender(event.target.value as PersonaGender)
                }
              >
                <option value="male">{t('tg.genderMale')}</option>
                <option value="female">{t('tg.genderFemale')}</option>
              </select>
            </FormField>
            {genderNote ? (
              <div className="notice" role="status" data-testid="tg-gender-note">
                <div>{t('tg.genderChangedPending')}</div>
                <div className="muted">{t('tg.genderChangeNote')}</div>
                <div className="form-actions">
                  <Button variant="primary" onClick={regenerateForGender}>
                    {t('tg.genderRegenerate')}
                  </Button>
                  <Button onClick={() => setGenderNote(false)}>
                    {t('tg.genderKeep')}
                  </Button>
                </div>
              </div>
            ) : null}
            <FormField label={t('colleagues.role')} htmlFor="tg-role">
              <select
                id="tg-role"
                value={form.role}
                onChange={(event) =>
                  setForm({ ...form, role: event.target.value as ColleagueRole })
                }
              >
                {ROLES.map((role) => (
                  <option key={role} value={role}>
                    {t(COLLEAGUE_ROLE[role])}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField
              label={t('colleagues.model')}
              htmlFor="tg-model"
              hint={
                configs && configs.length > 0 ? undefined : t('tg.noModels')
              }
            >
              <select
                id="tg-model"
                value={form.modelConfigId}
                onChange={(event) =>
                  setForm({ ...form, modelConfigId: event.target.value })
                }
                required
              >
                {(configs ?? []).map((config) => (
                  <option key={config.id} value={config.id}>
                    {config.display_name} ({config.model_id})
                  </option>
                ))}
              </select>
            </FormField>
            <FormField
              label={t('tg.legend')}
              htmlFor="tg-legend"
              hint={t('tg.legendHint')}
            >
              <textarea
                id="tg-legend"
                value={form.legend}
                onChange={(event) =>
                  setForm({ ...form, legend: event.target.value })
                }
                rows={3}
                required
              />
            </FormField>
            <FormField label={t('tg.traits')} htmlFor="tg-traits">
              <textarea
                id="tg-traits"
                value={form.traits}
                onChange={(event) =>
                  setForm({ ...form, traits: event.target.value })
                }
                rows={3}
                required
              />
            </FormField>
            <details className="persona-advanced">
              <summary>{t('tg.advanced')}</summary>
              <div className="form-row">
                <FormField label={t('colleagues.temperature')} htmlFor="tg-temperature">
                  <input
                    id="tg-temperature"
                    type="number"
                    min={0}
                    max={2}
                    step="0.1"
                    value={form.temperature}
                    onChange={(event) =>
                      setForm({ ...form, temperature: event.target.value })
                    }
                  />
                </FormField>
                <FormField label={t('colleagues.maxTokens')} htmlFor="tg-max-tokens">
                  <input
                    id="tg-max-tokens"
                    type="number"
                    min={1}
                    value={form.maxTokens}
                    onChange={(event) =>
                      setForm({ ...form, maxTokens: event.target.value })
                    }
                  />
                </FormField>
              </div>
            </details>
            <FormField label={t('tg.personaPreview')} htmlFor="tg-persona-preview">
              <textarea
                id="tg-persona-preview"
                value={personaText(form.legend, form.traits, t)}
                readOnly
                rows={4}
                data-testid="tg-persona-preview"
              />
            </FormField>
            <div className="form-actions">
              <Button
                type="submit"
                variant="primary"
                pending={creating}
                disabled={!form.modelConfigId || (configs ?? []).length === 0}
              >
                {creating ? t('common.creating') : t('common.create')}
              </Button>
              <Button
                onClick={() => {
                  setCreateOpen(false);
                  setForm(null);
                }}
              >
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </div>
  );
}
