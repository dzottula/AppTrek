import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { describeApiError } from '../../../api/errors';
import type {
  Colleague,
  ColleagueKind,
  ColleaguePatchRequest,
  ColleagueRevision,
  ColleagueStats,
  ModelConfig,
  ModelProvider,
} from '../../../api/types';
import { useApiClient, useAuth } from '../../../auth/AuthProvider';
import { formatDateTime } from '../../../app/dates';
import { colleagueStatusLabel } from '../../../app/colleagueStatus';
import {
  HANDLE_PATTERN,
  describeHandleError,
  handleFieldNotes,
  useHandleCheck,
  type HandleServerError,
} from '../../../app/colleagueHandle';
import { nameFor, useParticipantNames } from '../../../app/participantNames';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { SecretaryEditor, mention } from '../../settings/SecretaryEditor';
import { ModelConfigSelect } from '../../settings/ModelConfigSelect';
import {
  availableModelConfigs,
  defaultModelId,
  modelOptionsAvailability,
} from '../../settings/modelAvailability';
import { useLocation } from 'react-router-dom';
import { useI18n } from '../../../i18n';
import type { TranslationKey } from '../../../i18n/ru';
import {
  Avatar,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FormField,
  LoadingState,
  Tabs,
} from '../../../shared/ui';
import { portraitForColleague } from '../../../shared/ui/portraits';

const HONEST_TABS: TranslationKey[] = [
  'cp.tabProjects',
  'cp.tabSkills',
  'cp.tabMemory',
  'cp.tabExperience',
];

type PanelTab = 'cp.tabProfile' | 'cp.tabConfig' | 'cp.tabStats' | (typeof HONEST_TABS)[number];

const TAB_KEYS: TranslationKey[] = [
  'cp.tabProfile',
  'cp.tabConfig',
  'cp.tabStats',
  ...HONEST_TABS,
];

const COLLEAGUE_ROLE: Record<Colleague['role'], TranslationKey> = {
  system_secretary: 'colleagues.role.system_secretary',
  developer: 'colleagues.role.developer',
  reviewer: 'colleagues.role.reviewer',
};

const COLLEAGUE_KIND: Record<ColleagueKind, TranslationKey> = {
  internal: 'cp.kindInternal',
  external: 'cp.kindExternal',
};

// Жизненный цикл коллеги: тексты подтверждения описывают реальные последствия.
type LifecycleAction = 'disable' | 'enable' | 'archive' | 'restore';

const LIFECYCLE: Record<
  LifecycleAction,
  { title: TranslationKey; text: TranslationKey; confirm: TranslationKey; danger: boolean }
> = {
  disable: {
    title: 'cp.lifecycle.disableTitle',
    text: 'cp.lifecycle.disableText',
    confirm: 'cp.lifecycle.disable',
    danger: true,
  },
  enable: {
    title: 'cp.lifecycle.enableTitle',
    text: 'cp.lifecycle.enableText',
    confirm: 'cp.lifecycle.enable',
    danger: false,
  },
  archive: {
    title: 'cp.lifecycle.archiveTitle',
    text: 'cp.lifecycle.archiveText',
    confirm: 'cp.lifecycle.archive',
    danger: true,
  },
  restore: {
    title: 'cp.lifecycle.restoreTitle',
    text: 'cp.lifecycle.restoreText',
    confirm: 'cp.lifecycle.restore',
    danger: false,
  },
};

type EditRole = 'developer' | 'reviewer';

function temperatureOf(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '—';
  }
  return String(value);
}

// Честная статистика: null — «нет данных», не ноль (ADR-057).
function statsValue(value: number | null, t: (key: TranslationKey) => string): string {
  return value === null ? t('cp.statsNoData') : String(value);
}

export function ColleaguePanel({ colleagueId }: { colleagueId: string }) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const names = useParticipantNames();

  const location = useLocation();
  const [tab, setTab] = useState<PanelTab>(location.search.includes('tab=config') ? 'cp.tabConfig' : 'cp.tabProfile');

  const [colleague, setColleague] = useState<Colleague | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Модели и провайдеры загружаются независимо: отказ провайдеров блокирует
  // модели с причиной, а не прячет их.
  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  const [configsError, setConfigsError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ModelProvider[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<ColleagueRevision[] | null>(null);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);

  const [stats, setStats] = useState<ColleagueStats | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);

  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionPersona, setRevisionPersona] = useState('');
  const [revisionModel, setRevisionModel] = useState('');
  const [revisionTemperature, setRevisionTemperature] = useState('0.7');
  const [revisionMaxTokens, setRevisionMaxTokens] = useState('');
  const [revisionSaving, setRevisionSaving] = useState(false);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [revisionSaved, setRevisionSaved] = useState(false);

  const [toExternalOpen, setToExternalOpen] = useState(false);
  const [toInternalOpen, setToInternalOpen] = useState(false);
  const [toInternalModel, setToInternalModel] = useState('');
  const [toInternalPersona, setToInternalPersona] = useState('');
  const [kindSaving, setKindSaving] = useState(false);
  const [kindError, setKindError] = useState<string | null>(null);
  const [kindSaved, setKindSaved] = useState(false);

  const [lifecycleOpen, setLifecycleOpen] = useState<LifecycleAction | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  // Сырой код причины (например, transfer_lead_first) остаётся при обработке.
  const [lifecycleCode, setLifecycleCode] = useState<string | null>(null);
  const [lifecycleDenied, setLifecycleDenied] = useState(false);

  const [editName, setEditName] = useState('');
  const [editHandle, setEditHandle] = useState('');
  const [editRole, setEditRole] = useState<EditRole>('developer');
  const [editExternalModel, setEditExternalModel] = useState('');
  const [editExternalHarness, setEditExternalHarness] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editSaved, setEditSaved] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editHandleError, setEditHandleError] = useState<HandleServerError | null>(null);

  const isAdmin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );

  const status: Colleague['status'] = colleague?.status ?? 'active';
  const active = status === 'active';
  const archived = status === 'archived';
  // Штатное редактирование доступно активному и отключённому коллеге;
  // архивный открыт только для просмотра.
  const editable = isAdmin && colleague !== null && !archived;
  const handleCheck = useHandleCheck(editable);
  const resetHandleCheck = handleCheck.reset;

  const reload = useCallback(async () => {
    const loaded = await client.getColleague(colleagueId);
    setColleague(loaded);
  }, [client, colleagueId]);

  const availability = useMemo(
    () => modelOptionsAvailability(configs ?? [], providers),
    [configs, providers],
  );

  const activeConfigs = useMemo(
    () => availableModelConfigs(configs ?? [], availability),
    [configs, availability],
  );

  // Подпись у списка моделей: сначала ошибки загрузки, затем «нет доступных».
  const modelHint = providersError
    ? `${t('models.providersLoadError')} ${providersError}`
    : configsError
      ? configsError
      : activeConfigs.length
        ? undefined
        : t('cp.noActiveModels');

  useEffect(() => {
    let live = true;
    setLoading(true);
    setLoadError(null);
    setColleague(null);
    setRevisions(null);
    setRevisionsError(null);
    setStats(null);
    setStatsError(null);
    setRevisionOpen(false);
    setRevisionSaved(false);
    setKindSaved(false);
    setKindError(null);
    setLifecycleOpen(null);
    setLifecycleError(null);
    setLifecycleCode(null);
    setLifecycleDenied(false);
    setEditSaved(false);
    setEditError(null);
    setEditHandleError(null);
    void (async () => {
      const [colleagueRes, configsRes, providersRes, revisionsRes] =
        await Promise.allSettled([
          client.getColleague(colleagueId),
          client.listModelConfigs(),
          client.listModelProviders(),
          client.listColleagueRevisions(colleagueId),
        ]);
      if (!live) {
        return;
      }
      if (colleagueRes.status === 'rejected') {
        setLoadError(describeApiError(colleagueRes.reason, t).message);
        setLoading(false);
        return;
      }
      const loaded = colleagueRes.value;
      const loadedConfigs =
        configsRes.status === 'fulfilled' ? configsRes.value : null;
      const loadedProviders =
        providersRes.status === 'fulfilled' ? providersRes.value : null;
      setColleague(loaded);
      setConfigs(loadedConfigs);
      setConfigsError(
        configsRes.status === 'fulfilled'
          ? null
          : describeApiError(configsRes.reason, t).message,
      );
      setProviders(loadedProviders);
      setProvidersError(
        providersRes.status === 'fulfilled'
          ? null
          : describeApiError(providersRes.reason, t).message,
      );
      setRevisions(
        revisionsRes.status === 'fulfilled' ? revisionsRes.value : null,
      );
      setRevisionsError(
        revisionsRes.status === 'fulfilled'
          ? null
          : describeApiError(revisionsRes.reason, t).message,
      );
      const loadedAvailability = modelOptionsAvailability(
        loadedConfigs ?? [],
        loadedProviders,
      );
      const currentModelId = loaded.revision?.model_config_id ?? null;
      if (loaded.revision) {
        setRevisionPersona(loaded.revision.persona_text ?? '');
        setRevisionTemperature(temperatureOf(loaded.revision.temperature));
        setRevisionMaxTokens(String(loaded.revision.max_tokens ?? ''));
      }
      // По умолчанию подставляется только доступная модель.
      setRevisionModel(
        defaultModelId(loadedConfigs ?? [], loadedAvailability, currentModelId),
      );
      setLoading(false);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, colleagueId]);

  // Форма редактирования следует за карточкой: после сохранения или любого
  // действия поля показывают серверное состояние коллеги.
  useEffect(() => {
    if (!colleague) {
      return;
    }
    setEditName(colleague.name);
    setEditHandle(colleague.handle);
    setEditRole(colleague.role === 'reviewer' ? 'reviewer' : 'developer');
    setEditExternalModel(colleague.external_model ?? '');
    setEditExternalHarness(colleague.external_harness ?? '');
    setEditError(null);
    setEditHandleError(null);
    resetHandleCheck();
  }, [colleague, resetHandleCheck]);

  // Статистика загружается при открытии вкладки; null — «нет данных».
  useEffect(() => {
    if (tab !== 'cp.tabStats' || stats !== null) {
      return;
    }
    let activeRequest = true;
    void (async () => {
      try {
        const loaded = await client.getColleagueStats(colleagueId);
        if (activeRequest) {
          setStats(loaded);
          setStatsError(null);
        }
      } catch (err) {
        if (activeRequest) {
          setStatsError(describeApiError(err, t).message);
        }
      }
    })();
    return () => {
      activeRequest = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, colleagueId, client, stats]);

  const modelLabel = useCallback(
    (modelConfigId: string | null | undefined) => {
      if (!modelConfigId) {
        return '—';
      }
      const config = configs?.find((entry) => entry.id === modelConfigId);
      return config ? `${config.display_name} (${config.model_id})` : modelConfigId;
    },
    [configs],
  );

  async function refreshAll() {
    setRevisionSaved(false);
    setKindSaved(false);
    try {
      await reload();
    } catch (err) {
      setLoadError(describeApiError(err, t).message);
    }
    try {
      setRevisions(await client.listColleagueRevisions(colleagueId));
      setRevisionsError(null);
    } catch (err) {
      setRevisionsError(describeApiError(err, t).message);
    }
    try {
      setStats(await client.getColleagueStats(colleagueId));
      setStatsError(null);
    } catch (err) {
      setStatsError(describeApiError(err, t).message);
    }
  }

  function openLifecycle(action: LifecycleAction) {
    setLifecycleError(null);
    setLifecycleCode(null);
    setLifecycleDenied(false);
    setLifecycleOpen(action);
  }

  async function onLifecycle() {
    if (!lifecycleOpen) {
      return;
    }
    const actions = {
      disable: client.disableColleague,
      enable: client.enableColleague,
      archive: client.archiveColleague,
      restore: client.restoreColleague,
    };
    setLifecycleBusy(true);
    setLifecycleError(null);
    setLifecycleCode(null);
    setLifecycleDenied(false);
    try {
      await actions[lifecycleOpen](colleagueId);
      setLifecycleOpen(null);
      await refreshAll();
    } catch (err) {
      // Диалог закрывается, чтобы понятный текст ошибки был виден.
      setLifecycleOpen(null);
      const described = describeApiError(err, t);
      if (described.code === 'http_403' || described.code === 'insufficient_role') {
        setLifecycleDenied(true);
      } else {
        setLifecycleError(described.message);
        setLifecycleCode(described.code);
      }
    } finally {
      setLifecycleBusy(false);
    }
  }

  const editDirty =
    colleague !== null &&
    (editName.trim() !== colleague.name ||
      editHandle.trim() !== colleague.handle ||
      (colleague.role !== 'system_secretary' && editRole !== colleague.role) ||
      (colleague.kind === 'external' &&
        ((editExternalModel.trim() || null) !== (colleague.external_model ?? null) ||
          (editExternalHarness.trim() || null) !==
            (colleague.external_harness ?? null))));

  async function onEditSubmit(event: FormEvent) {
    event.preventDefault();
    if (!colleague || !editDirty) {
      return;
    }
    // PATCH меняет только переданные поля: собираем одни изменения.
    const body: ColleaguePatchRequest = {};
    const name = editName.trim();
    const handle = editHandle.trim();
    if (name !== colleague.name) {
      body.name = name;
    }
    if (handle !== colleague.handle) {
      body.handle = handle;
    }
    if (colleague.role !== 'system_secretary' && editRole !== colleague.role) {
      body.role = editRole;
    }
    if (colleague.kind === 'external') {
      const externalModel = editExternalModel.trim();
      const externalHarness = editExternalHarness.trim();
      if ((externalModel || null) !== (colleague.external_model ?? null)) {
        body.external_model = externalModel || null;
      }
      if ((externalHarness || null) !== (colleague.external_harness ?? null)) {
        body.external_harness = externalHarness || null;
      }
    }
    setEditSaving(true);
    setEditError(null);
    setEditHandleError(null);
    setEditSaved(false);
    try {
      await client.updateColleague(colleagueId, body);
      await refreshAll();
      setEditSaved(true);
    } catch (err) {
      const fieldError = describeHandleError(err, handle, t);
      if (fieldError) {
        setEditHandleError(fieldError);
      } else {
        setEditError(describeApiError(err, t).message);
      }
    } finally {
      setEditSaving(false);
    }
  }

  async function onAddRevision(event: FormEvent) {
    event.preventDefault();
    // Внешнему коллеге модель не передаётся: persona-only ревизия (ADR-057).
    if (colleague?.kind === 'internal' && !revisionModel) {
      return;
    }
    setRevisionSaving(true);
    setRevisionError(null);
    setRevisionSaved(false);
    try {
      const body =
        colleague?.kind === 'external'
          ? { persona_text: revisionPersona.trim(), model_config_id: null }
          : {
              persona_text: revisionPersona.trim(),
              model_config_id: revisionModel,
              temperature: Number(revisionTemperature),
              max_tokens: revisionMaxTokens.trim() ? Number(revisionMaxTokens) : null,
            };
      await client.addColleagueRevision(colleagueId, body);
      setRevisionOpen(false);
      await refreshAll();
      setRevisionSaved(true);
    } catch (err) {
      setRevisionError(describeApiError(err, t).message);
    } finally {
      setRevisionSaving(false);
    }
  }

  async function onMakeExternal() {
    setKindSaving(true);
    setKindError(null);
    setKindSaved(false);
    try {
      await client.updateColleague(colleagueId, { kind: 'external' });
      setToExternalOpen(false);
      await refreshAll();
      setKindSaved(true);
    } catch (err) {
      setKindError(describeApiError(err, t).message);
    } finally {
      setKindSaving(false);
    }
  }

  async function onMakeInternal(event: FormEvent) {
    event.preventDefault();
    if (!toInternalModel) {
      return;
    }
    setKindSaving(true);
    setKindError(null);
    setKindSaved(false);
    try {
      await client.updateColleague(colleagueId, {
        kind: 'internal',
        model_config_id: toInternalModel,
        persona_text: toInternalPersona.trim() || null,
      });
      setToInternalOpen(false);
      setToInternalPersona('');
      await refreshAll();
      setKindSaved(true);
    } catch (err) {
      setKindError(describeApiError(err, t).message);
    } finally {
      setKindSaving(false);
    }
  }

  // Ранняя проверка относится к показанному handle и только если он изменён.
  const handleChanged = colleague !== null && editHandle.trim() !== colleague.handle;
  const currentCheck =
    handleChanged && handleCheck.check?.handle === editHandle.trim()
      ? handleCheck.check
      : null;
  const editHandleNotes = handleFieldNotes({
    check: currentCheck,
    serverError: editHandleError,
    onApply: (suggestion) => {
      setEditHandleError(null);
      setEditSaved(false);
      setEditHandle(suggestion);
      handleCheck.run(suggestion);
    },
    t,
  });

  if (loading) {
    return <LoadingState label={t('cp.loading')} />;
  }

  if (!colleague) {
    return (
      <div className="stack">
        <ErrorState description={loadError ?? t('common.error')} />
        <p className="muted">{t('cp.backToTeam')}: /team</p>
      </div>
    );
  }

  return (
    <div className="stack taskpanel">
      <div className="taskpanel-head">
        <div className="row">
          <Avatar
            name={colleague.name}
            size={76}
            portrait={portraitForColleague(colleague)}
          />
          <div>
            <h2>
              {colleague.name} <span className="muted">@{colleague.handle}</span>
            </h2>
            <p className="muted">
              {t(COLLEAGUE_ROLE[colleague.role])} ·{' '}
              {t(COLLEAGUE_KIND[colleague.kind])} ·{' '}
              {colleagueStatusLabel(colleague.status, t)}
            </p>
          </div>
        </div>
        <p className="muted">
          {t('cp.fieldCreated')}: {formatDateTime(colleague.created_at, lang)}
        </p>
      </div>

      {isAdmin && active && tab === 'cp.tabProfile' &&
        <SecretaryEditor key={colleague.handle} row={colleague} reload={refreshAll}/>}
      <Tabs
        tabs={TAB_KEYS.map((key) => ({ id: key, label: t(key) }))}
        active={tab}
        onChange={(id) => setTab(id as PanelTab)}
        ariaLabel={t('entity.colleague')}
      />

      {tab === 'cp.tabProfile' ? (
        <>
          {archived ? (
            <div className="notice" role="status" data-testid="cp-archived-note">
              {t('cp.noteArchived')}
            </div>
          ) : active ? null : (
            <div className="notice" role="status" data-testid="cp-disabled-note">
              {t('cp.noteDisabled')}
            </div>
          )}
          <section className="card">
            <h3>{t('cp.tabProfile')}</h3>
            <dl className="kv">
              <dt>{t('cp.fieldName')}</dt>
              <dd>{colleague.name}</dd>
              <dt>{t('cp.fieldHandle')}</dt>
              <dd>@{colleague.handle}</dd>
              <dt>{t('cp.fieldRole')}</dt>
              <dd>{t(COLLEAGUE_ROLE[colleague.role])}</dd>
              <dt>{t('cp.fieldKind')}</dt>
              <dd>{t(COLLEAGUE_KIND[colleague.kind])}</dd>
              <dt>{t('cp.fieldStatus')}</dt>
              <dd>{colleagueStatusLabel(colleague.status, t)}</dd>
              {colleague.kind === 'external' ? (
                <>
                  <dt>{t('colleagues.externalModel')}</dt>
                  <dd data-testid="cp-external-model">{colleague.external_model ?? '—'}</dd>
                  <dt>{t('colleagues.externalHarness')}</dt>
                  <dd data-testid="cp-external-harness">{colleague.external_harness ?? '—'}</dd>
                </>
              ) : null}
              <dt>{t('cp.fieldCreated')}</dt>
              <dd>{formatDateTime(colleague.created_at, lang)}</dd>
            </dl>
            {colleague.kind === 'external' ? (
              <p className="hint">{t('cp.externalConfigNote')}</p>
            ) : (
              <p className="hint">{t('cp.modelNote')}</p>
            )}
            <h4>{t('cp.persona')}</h4>
            {colleague.revision?.persona_text ? (
              <pre className="spec-body">{colleague.revision.persona_text}</pre>
            ) : (
              <p className="muted">{t('cp.personaEmpty')}</p>
            )}
            {isAdmin ? (
              <>
                <div className="form-actions" data-testid="cp-lifecycle">
                  {status === 'active' ? (
                    <>
                      <Button variant="danger" onClick={() => openLifecycle('disable')}>
                        {t('cp.lifecycle.disable')}
                      </Button>
                      <Button variant="danger" onClick={() => openLifecycle('archive')}>
                        {t('cp.lifecycle.archive')}
                      </Button>
                    </>
                  ) : null}
                  {status === 'disabled' ? (
                    <>
                      <Button variant="primary" onClick={() => openLifecycle('enable')}>
                        {t('cp.lifecycle.enable')}
                      </Button>
                      <Button variant="danger" onClick={() => openLifecycle('archive')}>
                        {t('cp.lifecycle.archive')}
                      </Button>
                    </>
                  ) : null}
                  {status === 'archived' ? (
                    <Button variant="primary" onClick={() => openLifecycle('restore')}>
                      {t('cp.lifecycle.restore')}
                    </Button>
                  ) : null}
                </div>
                {lifecycleError ? (
                  <div className="error-banner" role="alert" data-testid="cp-lifecycle-error">
                    {lifecycleError}
                    {lifecycleCode ? <span className="muted"> · {lifecycleCode}</span> : null}
                  </div>
                ) : null}
                {lifecycleDenied ? <ErrorState description={t('cp.manageDenied')} /> : null}
              </>
            ) : (
              <p className="hint">{t('cp.manageDenied')}</p>
            )}
          </section>
          {editable ? (
            <section className="card" data-testid="cp-edit">
              <h3>{t('cp.editTitle')}</h3>
              {editSaved ? (
                <div className="notice" role="status">
                  {t('cp.editSaved')}
                </div>
              ) : null}
              <ErrorBanner message={editError} />
              <form className="form" onSubmit={onEditSubmit}>
                <FormField label={t('colleagues.name')} htmlFor="cp-edit-name">
                  <input
                    id="cp-edit-name"
                    value={editName}
                    maxLength={200}
                    required
                    onChange={(event) => {
                      setEditSaved(false);
                      setEditHandleError(null);
                      setEditName(event.target.value);
                      // Смена имени предлагает согласованное упоминание.
                      const suggested = mention(event.target.value);
                      setEditHandle(suggested);
                      if (suggested.trim() !== colleague.handle) {
                        handleCheck.schedule(suggested);
                      }
                    }}
                  />
                </FormField>
                <FormField
                  label={t('colleagues.handle')}
                  htmlFor="cp-edit-handle"
                  error={editHandleNotes.error}
                  hint={editHandleNotes.hint}
                >
                  <input
                    id="cp-edit-handle"
                    value={editHandle}
                    pattern="[a-z0-9_.-]{3,32}"
                    maxLength={32}
                    required
                    onChange={(event) => {
                      setEditSaved(false);
                      setEditHandleError(null);
                      const handle = event.target.value;
                      setEditHandle(handle);
                      if (handle.trim() !== colleague.handle) {
                        handleCheck.schedule(handle);
                      } else {
                        handleCheck.reset();
                      }
                    }}
                    onBlur={() => {
                      if (editHandle.trim() !== colleague.handle) {
                        handleCheck.run(editHandle);
                      }
                    }}
                  />
                </FormField>
                <FormField
                  label={t('colleagues.role')}
                  htmlFor="cp-edit-role"
                  hint={
                    colleague.role === 'system_secretary' ? t('cp.roleLocked') : undefined
                  }
                >
                  {colleague.role === 'system_secretary' ? (
                    <select id="cp-edit-role" value="system_secretary" disabled>
                      <option value="system_secretary">
                        {t('colleagues.role.system_secretary')}
                      </option>
                    </select>
                  ) : (
                    <select
                      id="cp-edit-role"
                      value={editRole}
                      onChange={(event) => {
                        setEditSaved(false);
                        setEditRole(event.target.value as EditRole);
                      }}
                    >
                      <option value="developer">{t('colleagues.role.developer')}</option>
                      <option value="reviewer">{t('colleagues.role.reviewer')}</option>
                    </select>
                  )}
                </FormField>
                {colleague.kind === 'external' ? (
                  <>
                    <p className="muted">{t('colleagues.externalFieldsHint')}</p>
                    <FormField
                      label={t('colleagues.externalModel')}
                      htmlFor="cp-edit-external-model"
                    >
                      <input
                        id="cp-edit-external-model"
                        value={editExternalModel}
                        maxLength={200}
                        onChange={(event) => {
                          setEditSaved(false);
                          setEditExternalModel(event.target.value);
                        }}
                      />
                    </FormField>
                    <FormField
                      label={t('colleagues.externalHarness')}
                      htmlFor="cp-edit-external-harness"
                    >
                      <input
                        id="cp-edit-external-harness"
                        value={editExternalHarness}
                        maxLength={200}
                        onChange={(event) => {
                          setEditSaved(false);
                          setEditExternalHarness(event.target.value);
                        }}
                      />
                    </FormField>
                  </>
                ) : null}
                <div className="form-actions">
                  <Button
                    type="submit"
                    variant="primary"
                    pending={editSaving}
                    disabled={
                      !editDirty ||
                      !editName.trim() ||
                      !HANDLE_PATTERN.test(editHandle.trim())
                    }
                  >
                    {editSaving ? t('common.saving') : t('common.save')}
                  </Button>
                </div>
              </form>
            </section>
          ) : null}
        </>
      ) : null}

      {tab === 'cp.tabConfig' ? (
        <>
          {colleague.kind === 'external' ? (
            <p className="muted" role="status">
              {t('cp.externalConfigNote')}
            </p>
          ) : (
            <>
              <p>{t('cp.newRevisionNote')}</p>
              {colleague.role==='system_secretary' && <p>{lang==='ru'?'Для точных ответов используйте низкую температуру.':'Use a low temperature for precise answers.'}</p>}
            </>
          )}
          <section className="card">
            <h3>{t('cp.revisionCurrent')}</h3>
            {colleague.revision ? (
              <dl className="kv">
                <dt>{t('colleagues.revision')}</dt>
                <dd>v{colleague.revision.revision_number}</dd>
                <dt>{t('cp.revisionModel')}</dt>
                <dd>{modelLabel(colleague.revision.model_config_id)}</dd>
                {colleague.kind === 'internal' ? (
                  <>
                    <dt>{t('colleagues.temperature')}</dt>
                    <dd>{temperatureOf(colleague.revision.temperature)}</dd>
                    <dt>{t('colleagues.maxTokens')}</dt>
                    <dd>{colleague.revision.max_tokens ?? '—'}</dd>
                  </>
                ) : null}
                <dt>{t('cp.revisionAuthor')}</dt>
                <dd>{nameFor(names, colleague.revision.created_by)}</dd>
                <dt>{t('common.created')}</dt>
                <dd>{formatDateTime(colleague.revision.created_at, lang)}</dd>
              </dl>
            ) : (
              <p className="muted">{t('cp.revisionEmpty')}</p>
            )}
          </section>

          {isAdmin && !archived ? (
            <section className="card">
              <h3>{t('cp.kindChangeTitle')}</h3>
              <p className="muted">{t('cp.kindChangeNote')}</p>
              {kindSaved ? (
                <div className="notice" role="status">
                  {t('cp.kindSaved')}
                </div>
              ) : null}
              <ErrorBanner message={kindError} />
              {colleague.kind === 'internal' ? (
                <Button
                  variant="danger"
                  disabled={colleague.role === 'system_secretary'}
                  onClick={() => {
                    setKindError(null);
                    setToExternalOpen(true);
                  }}
                >
                  {t('cp.toExternal')}
                </Button>
              ) : !toInternalOpen ? (
                <Button
                  variant="primary"
                  disabled={activeConfigs.length === 0}
                  onClick={() => {
                    setKindError(null);
                    setKindSaved(false);
                    setToInternalModel(defaultModelId(configs ?? [], availability, null));
                    setToInternalOpen(true);
                  }}
                >
                  {t('cp.toInternal')}
                </Button>
              ) : (
                <form className="form" onSubmit={onMakeInternal}>
                  <FormField
                    label={t('cp.toInternalModel')}
                    htmlFor="cp-kind-model"
                    hint={modelHint}
                  >
                    <ModelConfigSelect
                      id="cp-kind-model"
                      value={toInternalModel}
                      onChange={setToInternalModel}
                      configs={configs ?? []}
                      availability={availability}
                      required
                    />
                  </FormField>
                  <FormField
                    label={t('cp.toInternalPersona')}
                    htmlFor="cp-kind-persona"
                  >
                    <textarea
                      id="cp-kind-persona"
                      value={toInternalPersona}
                      onChange={(event) =>
                        setToInternalPersona(event.target.value)
                      }
                      rows={4}
                    />
                  </FormField>
                  <p className="hint">{t('cp.toInternalHint')}</p>
                  <div className="form-actions">
                    <Button type="submit" variant="primary" pending={kindSaving}>
                      {kindSaving ? t('common.saving') : t('cp.toInternal')}
                    </Button>
                    <Button onClick={() => setToInternalOpen(false)}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                </form>
              )}
              {colleague.role === 'system_secretary' ? (
                <p className="hint">{t('cp.secretaryKindLocked')}</p>
              ) : null}
              {activeConfigs.length === 0 && colleague.kind === 'external' ? (
                <p className="hint">{t('tg.noModelsNote')}</p>
              ) : null}
            </section>
          ) : null}

          {isAdmin ? (
            <section className="card">
              <h3>{t('cp.newRevision')}</h3>
              {revisionSaved ? (
                <div className="notice" role="status">
                  {t('cp.revisionSaved')}
                </div>
              ) : null}
              <ErrorBanner message={revisionError} />
              {!active ? (
                // Сервер отклоняет ревизию у неактивного коллеги.
                <p className="hint" data-testid="cp-revision-inactive">
                  {t('cp.newRevisionInactive')}
                </p>
              ) : !revisionOpen ? (
                <Button
                  variant="primary"
                  onClick={() => {
                    setRevisionError(null);
                    setRevisionSaved(false);
                    setRevisionOpen(true);
                  }}
                >
                  {t('cp.newRevision')}
                </Button>
              ) : (
                <form className="form" onSubmit={onAddRevision}>
                  <FormField
                    label={t('cp.persona')}
                    htmlFor="cp-revision-persona"
                  >
                    <textarea
                      id="cp-revision-persona"
                      value={revisionPersona}
                      onChange={(event) =>
                        setRevisionPersona(event.target.value)
                      }
                      rows={4}
                      required
                    />
                  </FormField>
                  {colleague.kind === 'external' ? (
                    <p className="hint">{t('cp.externalConfigNote')}</p>
                  ) : (
                    <>
                      <FormField
                        label={t('cp.revisionModel')}
                        htmlFor="cp-revision-model"
                        hint={modelHint}
                      >
                        <ModelConfigSelect
                          id="cp-revision-model"
                          value={revisionModel}
                          onChange={setRevisionModel}
                          configs={configs ?? []}
                          availability={availability}
                          required
                        />
                      </FormField>
                      <div className="form-row">
                        <FormField
                          label={t('colleagues.temperature')}
                          htmlFor="cp-revision-temperature"
                        >
                          <input type="range" min="0" max="2" step="0.1" value={revisionTemperature}
                            aria-label={lang==='ru'?'Температура ответа':'Response temperature'}
                            onChange={e=>setRevisionTemperature(e.target.value)}/>
                          <input
                            id="cp-revision-temperature"
                            type="number"
                            min={0}
                            max={2}
                            step="0.1"
                            value={revisionTemperature}
                            onChange={(event) =>
                              setRevisionTemperature(event.target.value)
                            }
                          />
                        </FormField>
                        <FormField
                          label={t('colleagues.maxTokens')}
                          htmlFor="cp-revision-max-tokens"
                        >
                          <input
                            id="cp-revision-max-tokens"
                            type="number"
                            min={1}
                            value={revisionMaxTokens}
                            onChange={(event) =>
                              setRevisionMaxTokens(event.target.value)
                            }
                          />
                        </FormField>
                      </div>
                    </>
                  )}
                  <div className="form-actions">
                    <Button
                      type="submit"
                      variant="primary"
                      pending={revisionSaving}
                      disabled={colleague.kind === 'internal' && (!revisionModel || !activeConfigs.length)}
                    >
                      {revisionSaving ? t('common.saving') : t('common.save')}
                    </Button>
                    <Button onClick={() => setRevisionOpen(false)}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                </form>
              )}
            </section>
          ) : (
            <p className="hint">{t('cp.newRevisionDenied')}</p>
          )}

          <section className="card">
            <h3>{t('cp.revisionHistory')}</h3>
            <ErrorBanner message={revisionsError} />
            {revisions === null ? (
              revisionsError ? null : (
                <LoadingState label={t('common.loading')} />
              )
            ) : revisions.length === 0 ? (
              <p className="muted">{t('cp.revisionEmpty')}</p>
            ) : (
              <ul className="spec-list">
                {revisions.map((revision) => (
                  <li key={revision.id} className="spec-item">
                    <div className="spec-head">
                      <strong>v{revision.revision_number}</strong>
                      <span className="muted">
                        {formatDateTime(revision.created_at, lang)} ·{' '}
                        {t('cp.revisionAuthor')}: {nameFor(names, revision.created_by)} ·{' '}
                        {t('cp.revisionModel')}: {modelLabel(revision.model_config_id)}
                      </span>
                    </div>
                    {isAdmin && active && <button className="button" onClick={()=>{
                      setRevisionPersona(revision.persona_text ?? '');
                      setRevisionModel(revision.model_config_id ?? '');
                      setRevisionTemperature(temperatureOf(revision.temperature));
                      setRevisionMaxTokens(String(revision.max_tokens ?? ''));
                      setRevisionOpen(true);
                    }}>{lang==='ru'?'Взять за основу':'Use as a starting point'}</button>}
                    {revision.persona_text ? (
                      <pre className="spec-body">{revision.persona_text}</pre>
                    ) : (
                      <p className="muted">{t('cp.personaEmpty')}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}

      {tab === 'cp.tabStats' ? (
        <section className="card">
          <h3>{t('cp.tabStats')}</h3>
          <ErrorBanner message={statsError} />
          {statsError ? null : stats === null ? (
            <LoadingState label={t('common.loading')} />
          ) : (
            <>
              <dl className="kv">
                <dt>{t('cp.statsAssignments')}</dt>
                <dd>{statsValue(stats.assignments_total, t)}</dd>
                <dt>{t('cp.statsSubmissions')}</dt>
                <dd>{statsValue(stats.submissions_total, t)}</dd>
                <dt>{t('cp.statsReviews')}</dt>
                <dd>{statsValue(stats.reviews_total, t)}</dd>
                <dt>{t('cp.statsModelRuns')}</dt>
                <dd>{statsValue(stats.model_runs_total, t)}</dd>
              </dl>
              {stats.assignments_total === null ? (
                <p className="hint">{t('cp.statsNoParticipant')}</p>
              ) : null}
              {stats.kind === 'external' ? (
                <p className="hint">{t('cp.statsExternalRuns')}</p>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      {HONEST_TABS.includes(tab) ? (
        <EmptyState description={t('cp.sectionNotConnected')} />
      ) : null}

      <ConfirmDialog
        open={lifecycleOpen !== null}
        onClose={() => setLifecycleOpen(null)}
        onConfirm={() => void onLifecycle()}
        title={lifecycleOpen ? t(LIFECYCLE[lifecycleOpen].title) : ''}
        description={lifecycleOpen ? t(LIFECYCLE[lifecycleOpen].text) : undefined}
        confirmLabel={lifecycleOpen ? t(LIFECYCLE[lifecycleOpen].confirm) : ''}
        cancelLabel={t('common.cancel')}
        danger={lifecycleOpen ? LIFECYCLE[lifecycleOpen].danger : false}
        pending={lifecycleBusy}
      />

      <ConfirmDialog
        open={toExternalOpen}
        onClose={() => setToExternalOpen(false)}
        onConfirm={() => void onMakeExternal()}
        title={t('cp.toExternalTitle')}
        description={t('cp.toExternalText')}
        confirmLabel={t('cp.toExternal')}
        cancelLabel={t('common.cancel')}
        pending={kindSaving}
      />
    </div>
  );
}
