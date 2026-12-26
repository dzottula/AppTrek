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
  ColleagueCreateRequest,
  ColleagueKind,
  ColleagueRole,
  ModelConfig,
  ModelProvider,
  Participant,
  ProjectMember,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useProjects } from '../app/ProjectsProvider';
import { COLLEAGUE_STATUS_KEY } from '../app/colleagueStatus';
import {
  describeHandleError,
  handleFieldNotes,
  useHandleCheck,
  type HandleServerError,
} from '../app/colleagueHandle';
import { ModelConfigSelect } from '../app/settings/ModelConfigSelect';
import {
  availableModelConfigs,
  defaultModelId,
  modelOptionsAvailability,
} from '../app/settings/modelAvailability';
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
  cx,
} from '../shared/ui';
import {
  buildColleagueIndex,
  portraitForColleague,
  portraitForNewColleague,
  portraitForParticipant,
  type ColleaguePortraitContext,
} from '../shared/ui/portraits';

type TeamTab = 'all' | 'human' | 'ai' | 'archive';
type TeamView = 'cards' | 'table';

interface ProjectAssignment {
  projectId: string;
  role: string;
}

type TeamRow =
  | { kind: 'colleague'; colleague: Colleague }
  | { kind: 'person'; participant: Participant };

// Портрет ИИ-коллеги по коллеге; у человека монограмма (undefined). Участник
// получает портрет своего коллеги (инвариант «один коллега — один портрет»),
// без контекста — детерминированный резерв из библиотеки.
function portraitOf(
  row: TeamRow,
  colleagues?: ColleaguePortraitContext,
): string | undefined {
  return row.kind === 'colleague'
    ? portraitForColleague(row.colleague)
    : portraitForParticipant(row.participant, colleagues);
}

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
  kind: ColleagueKind;
  name: string;
  handle: string;
  gender: PersonaGender;
  role: ColleagueRole;
  legend: string;
  traits: string;
  modelConfigId: string;
  temperature: string;
  maxTokens: string;
  externalModel: string;
  externalHarness: string;
}

function formFromPersona(
  persona: GeneratedPersona,
  modelConfigId: string,
): PersonaFormState {
  return {
    kind: 'internal',
    name: persona.name,
    handle: persona.handle,
    gender: persona.gender,
    role: persona.role,
    legend: persona.legend,
    traits: persona.traits,
    modelConfigId,
    temperature: '0.7',
    maxTokens: '',
    externalModel: '',
    externalHarness: '',
  };
}

// Портрет в форме создания: детерминирован по handle/имени с учётом выбранного
// рода (UX-01.3). Один хелпер для предпросмотра и для сохранённого
// portrait_path — показанный и отправленный портрет не могут разойтись.
function formPortrait(form: PersonaFormState): string {
  return portraitForNewColleague(
    form.handle.trim() || form.name.trim() || 'new',
    form.gender,
  );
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
  const [providers, setProviders] = useState<ModelProvider[] | null>(null);
  const [configsError, setConfigsError] = useState<string | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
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
  const [createHandleError, setCreateHandleError] =
    useState<HandleServerError | null>(null);
  const handleCheck = useHandleCheck(createOpen && form !== null);

  const [repairing, setRepairing] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);
  const [repaired, setRepaired] = useState<number | null>(null);

  const isAdmin = useMemo(
    () =>
      (session?.memberships ?? []).some(
        (membership) =>
          membership.scope_kind === 'instance' && membership.role === 'admin',
      ),
    [session?.memberships],
  );

  // Доступность моделей определяется по правилам modelOptionsAvailability:
  // все настроенные модели видны, недоступные заблокированы с причиной.
  const availability = useMemo(
    () => modelOptionsAvailability(configs ?? [], providers),
    [configs, providers],
  );

  const availableConfigs = useMemo(
    () => availableModelConfigs(configs ?? [], availability),
    [configs, availability],
  );

  const load = useCallback(async () => {
    const attempt = ++reloadRef.current;
    setColleaguesError(null);
    setParticipantsDenied(false);
    const settled = await Promise.allSettled([
      client.listColleagues(),
      client.listParticipants(),
      client.listModelConfigs(),
      client.listModelProviders(),
    ]);
    if (reloadRef.current !== attempt) {
      return;
    }
    const [colleaguesRes, participantsRes, configsRes, providersRes] = settled;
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
    // Конфиги и провайдеры загружаются независимо: отказ провайдеров не
    // превращается в пустой список моделей — они блокируются с причиной.
    if (configsRes.status === 'fulfilled') {
      setConfigs(configsRes.value);
      setConfigsError(null);
    } else {
      setConfigs(null);
      setConfigsError(describeApiError(configsRes.reason, t).message);
    }
    if (providersRes.status === 'fulfilled') {
      setProviders(providersRes.value);
      setProvidersError(null);
    } else {
      setProviders(null);
      setProvidersError(describeApiError(providersRes.reason, t).message);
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
    const colleagueIds = new Set((colleagues ?? []).map((colleague) => colleague.id));
    (colleagues ?? []).forEach((colleague) =>
      result.push({ kind: 'colleague', colleague }),
    );
    (participants ?? []).forEach((participant) => {
      // Участник с явной связью colleague_id — тот же коллега, что уже показан
      // строкой colleague: дубля в списке нет. Объединение только по связи,
      // никогда по имени или handle.
      const linked = participant.colleague_id ?? null;
      if (linked !== null && colleagueIds.has(linked)) {
        return;
      }
      result.push({ kind: 'person', participant });
    });
    return result;
  }, [colleagues, participants]);

  // Коллеги без участника: админ может восстановить связи одной командой.
  const unlinkedColleagues = useMemo(
    () => (colleagues ?? []).filter((colleague) => !colleague.participant_id),
    [colleagues],
  );

  // Индекс «participant_id → коллега» строится один раз: строка списка
  // не пересобирает Map на каждый рендер (инвариант портретов UX-01.1).
  const colleagueIndex = useMemo(
    () => buildColleagueIndex(colleagues ?? []),
    [colleagues],
  );

  const visibleRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      const archived =
        row.kind === 'colleague'
          ? row.colleague.status === 'archived'
          : row.participant.archived;
      if (tab === 'human') {
        if (
          row.kind !== 'person' ||
          row.participant.kind !== 'human' ||
          archived
        ) {
          return false;
        }
      } else if (tab === 'ai') {
        // Неархивные коллеги: и активные, и отключённые.
        if (row.kind !== 'colleague' || archived) {
          return false;
        }
      } else if (tab === 'archive') {
        if (!archived) {
          return false;
        }
      } else if (archived) {
        // «Все»: неархивные коллеги и люди; архив — отдельная вкладка.
        return false;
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

  // Три состояния коллеги: активен, отключён (обратимая пауза), архивный.
  const statusOf = useCallback(
    (row: TeamRow) => {
      if (row.kind === 'colleague') {
        return t(COLLEAGUE_STATUS_KEY[row.colleague.status]);
      }
      return row.participant.archived ? t('pt.archived') : t('pset.active');
    },
    [t],
  );

  // Членства коллеги ищутся по его участнику (participant_id): без участника
  // проектов нет честно.
  const rowProjects = useCallback(
    (row: TeamRow): ProjectAssignment[] | null =>
      assignments.get(
        row.kind === 'colleague'
          ? (row.colleague.participant_id ?? '')
          : row.participant.id,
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
    setCreateHandleError(null);
    handleCheck.reset();
    setGenderNote(false);
    setForm(
      formFromPersona(
        generatePersona(takenHandles),
        defaultModelId(configs ?? [], availability, null),
      ),
    );
    setCreateOpen(true);
  }, [availability, configs, handleCheck, takenHandles]);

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
    if (!form) {
      return;
    }
    if (form.kind === 'internal' && !form.modelConfigId) {
      return;
    }
    setCreating(true);
    setCreateError(null);
    setCreateHandleError(null);
    // Внешнему коллеге модель и персона не передаются: подключение к
    // провайдеру AppTrek для него запрещено (ADR-057). Внешняя модель и
    // harness — справочные поля, уходят только если заполнены.
    const externalModel = form.externalModel.trim();
    const externalHarness = form.externalHarness.trim();
    // Тот же портрет, что показан в форме: детерминирован по handle/имени
    // с учётом рода, поэтому предпросмотр и сохранённый portrait_path
    // совпадают (UX-01.2, UX-01.3).
    const portraitPath = formPortrait(form);
    const body: ColleagueCreateRequest =
      form.kind === 'internal'
        ? {
            name: form.name.trim(),
            handle: form.handle.trim(),
            role: form.role,
            kind: 'internal',
            persona_text: personaText(form.legend, form.traits, t),
            model_config_id: form.modelConfigId,
            temperature: Number(form.temperature) || 0.7,
            max_tokens: form.maxTokens.trim() ? Number(form.maxTokens) : null,
            portrait_path: portraitPath,
          }
        : {
            name: form.name.trim(),
            handle: form.handle.trim(),
            role: form.role,
            kind: 'external',
            persona_text: null,
            model_config_id: null,
            portrait_path: portraitPath,
            ...(externalModel ? { external_model: externalModel } : {}),
            ...(externalHarness ? { external_harness: externalHarness } : {}),
          };
    try {
      const created = await client.createColleague(body);
      setCreateOpen(false);
      setForm(null);
      await load();
      navigate(`/colleagues/${created.id}`);
    } catch (err) {
      // Конфликт handle показывается у поля, а не общим баннером.
      const fieldError = describeHandleError(err, form.handle.trim(), t);
      if (fieldError) {
        setCreateHandleError(fieldError);
      } else {
        setCreateError(describeApiError(err, t).message);
      }
    } finally {
      setCreating(false);
    }
  }

  async function onRepair() {
    setRepairing(true);
    setRepairError(null);
    try {
      const result = await client.repairColleagueParticipants();
      setRepaired(result.linked_count);
      await load();
    } catch (err) {
      setRepairError(describeApiError(err, t).message);
    } finally {
      setRepairing(false);
    }
  }

  // Сообщения под полем handle относятся к показанному значению: ответ о
  // прежнем handle после правки не выводится.
  const currentCheck =
    form && handleCheck.check?.handle === form.handle.trim()
      ? handleCheck.check
      : null;
  const handleNotes = handleFieldNotes({
    check: currentCheck,
    serverError: createHandleError,
    onApply: (suggestion) => {
      setCreateHandleError(null);
      setForm((current) => (current ? { ...current, handle: suggestion } : current));
      handleCheck.run(suggestion);
    },
    t,
  });

  const closeCreate = () => {
    setCreateOpen(false);
    setForm(null);
    setCreateHandleError(null);
    handleCheck.reset();
  };

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  const tableColumns = [
    {
      key: 'name',
      header: t('tg.colName'),
      render: (row: TeamRow) => (
        <span className="row">
          <Avatar
            name={nameOf(row)}
            size={30}
            portrait={portraitOf(row, colleagueIndex)}
          />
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
        row.kind === 'colleague'
          ? row.colleague.kind === 'internal'
            ? t('tg.kindAiInternal')
            : t('tg.kindAiExternal')
          : t('pt.kindHuman'),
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
          return t('tg.noProjects');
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
        ) : (
          <>
            {configs !== null && configs.length === 0 ? (
              <div className="notice" role="status" data-testid="tg-no-models">
                {t('tg.noModels')}
                <div className="muted">{t('tg.noModelsNote')}</div>
              </div>
            ) : configs !== null && availableConfigs.length === 0 ? (
              <div className="notice" role="status" data-testid="tg-no-active-models">
                {t('tg.noActiveModels')}
              </div>
            ) : null}
            {providersError ? (
              <p className="error-banner" role="alert" data-testid="tg-providers-error">
                {t('models.providersLoadError')} {providersError}
              </p>
            ) : null}
            <div className="row-head">
              <span />
              <Button variant="primary" onClick={startCreate}>
                {t('tg.createAi')}
              </Button>
            </div>
          </>
        )
      ) : (
        <p className="hint">{t('tg.createAiDenied')}</p>
      )}

      {isAdmin && unlinkedColleagues.length > 0 ? (
        <div className="row wrap" data-testid="tg-repair">
          <Button
            variant="ghost"
            onClick={() => void onRepair()}
            pending={repairing}
          >
            {t('tg.repairLinks')}
          </Button>
        </div>
      ) : null}
      {repaired !== null ? (
        <p className="hint" role="status" data-testid="tg-repair-done">
          {t('tg.repairDone')} {repaired}
        </p>
      ) : null}
      {repairError ? (
        <p className="error-banner" role="alert">
          {repairError}
        </p>
      ) : null}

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
                  <Avatar
                    name={nameOf(row)}
                    portrait={portraitOf(row, colleagueIndex)}
                  />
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
                    {row.colleague.kind === 'external' &&
                    (row.colleague.external_model || row.colleague.external_harness) ? (
                      <p
                        className="muted project-description"
                        data-testid="colleague-external-info"
                      >
                        {[
                          row.colleague.external_model,
                          row.colleague.external_harness,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    ) : null}
                    <div className="chips">
                      <Badge tone="accent">{t(COLLEAGUE_ROLE[row.colleague.role])}</Badge>
                      <span
                        className="chip"
                        data-testid={`colleague-kind-${row.colleague.kind}`}
                      >
                        {row.colleague.kind === 'internal'
                          ? t('tg.kindBadgeInternal')
                          : t('tg.kindBadgeExternal')}
                      </span>
                      <span
                        className={cx(
                          'chip',
                          row.colleague.status !== 'active' && 'chip-warn',
                        )}
                        data-testid="colleague-status"
                      >
                        {statusOf(row)}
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
                    <span className="chip">{t('tg.noProjects')}</span>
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
        onClose={closeCreate}
        title={t('tg.createTitle')}
      >
        {form ? (
          <form className="form" onSubmit={onCreate}>
            <FormField label={t('tg.colleagueKind')} htmlFor="tg-kind">
              <select
                id="tg-kind"
                value={form.kind}
                onChange={(event) =>
                  setForm({ ...form, kind: event.target.value as ColleagueKind })
                }
              >
                <option value="internal">{t('tg.kindBadgeInternal')}</option>
                <option value="external">{t('tg.kindBadgeExternal')}</option>
              </select>
            </FormField>
            <p className="hint">{t('tg.kindHint')}</p>
            {form.kind === 'external' ? (
              <div className="notice" role="status" data-testid="tg-external-note">
                {t('tg.externalNote')}
              </div>
            ) : null}
            {form.kind === 'internal' ? (
              <>
                <p className="muted">{t('tg.portraitsNote')}</p>
                <div className="row">
                  <Avatar
                    name={form.name || '?'}
                    size={76}
                    portrait={formPortrait(form)}
                  />
                  <Button onClick={regenerate}>{t('tg.regenerate')}</Button>
                </div>
              </>
            ) : null}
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
            <FormField
              label={t('colleagues.handle')}
              htmlFor="tg-handle"
              error={handleNotes.error}
              hint={handleNotes.hint}
            >
              <input
                id="tg-handle"
                value={form.handle}
                onChange={(event) => {
                  setCreateHandleError(null);
                  const handle = event.target.value;
                  setForm({ ...form, handle });
                  handleCheck.schedule(handle);
                }}
                onBlur={() => handleCheck.run(form.handle)}
                pattern="[a-z0-9_.-]{3,32}"
                maxLength={32}
                required
              />
            </FormField>
            {form.kind === 'internal' ? (
              <>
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
              </>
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
            {form.kind === 'external' ? (
              <>
                <p className="muted">{t('colleagues.externalFieldsHint')}</p>
                <FormField
                  label={t('colleagues.externalModel')}
                  htmlFor="tg-external-model"
                >
                  <input
                    id="tg-external-model"
                    value={form.externalModel}
                    maxLength={200}
                    onChange={(event) =>
                      setForm({ ...form, externalModel: event.target.value })
                    }
                  />
                </FormField>
                <FormField
                  label={t('colleagues.externalHarness')}
                  htmlFor="tg-external-harness"
                >
                  <input
                    id="tg-external-harness"
                    value={form.externalHarness}
                    maxLength={200}
                    onChange={(event) =>
                      setForm({ ...form, externalHarness: event.target.value })
                    }
                  />
                </FormField>
              </>
            ) : null}
            {form.kind === 'internal' ? (
              <>
                <FormField
                  label={t('colleagues.model')}
                  htmlFor="tg-model"
                  hint={
                    providersError
                      ? `${t('models.providersLoadError')} ${providersError}`
                      : availableConfigs.length
                        ? undefined
                        : t(configs?.length ? 'tg.noActiveModels' : 'tg.noModels')
                  }
                >
                  <ModelConfigSelect
                    id="tg-model"
                    value={form.modelConfigId}
                    onChange={(modelConfigId) =>
                      setForm({ ...form, modelConfigId })
                    }
                    configs={configs ?? []}
                    availability={availability}
                    required
                  />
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
              </>
            ) : null}
            <div className="form-actions">
              <Button
                type="submit"
                variant="primary"
                pending={creating}
                disabled={form.kind === 'internal' && (!form.modelConfigId || !availableConfigs.length)}
              >
                {creating ? t('common.creating') : t('common.create')}
              </Button>
              <Button onClick={closeCreate}>{t('common.cancel')}</Button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </div>
  );
}
