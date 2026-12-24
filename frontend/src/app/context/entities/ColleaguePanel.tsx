import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { describeApiError } from '../../../api/errors';
import type {
  Colleague,
  ColleagueKind,
  ColleagueRevision,
  ColleagueStats,
  ModelConfig,
  ModelProvider,
} from '../../../api/types';
import { useApiClient, useAuth } from '../../../auth/AuthProvider';
import { formatDateTime } from '../../../app/dates';
import { isModelActive } from '../../settings/pmStatus';
import { nameFor, useParticipantNames } from '../../../app/participantNames';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { SecretaryEditor } from '../../settings/SecretaryEditor';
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

  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  const [providers, setProviders] = useState<ModelProvider[] | null>(null);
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

  const [disableOpen, setDisableOpen] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);
  const [disableDenied, setDisableDenied] = useState(false);

  const isAdmin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );

  const reload = useCallback(async () => {
    const loaded = await client.getColleague(colleagueId);
    setColleague(loaded);
  }, [client, colleagueId]);

  // В ревизии можно выбрать только активные модели (включена модель и её
  // провайдер): список ведёт себя так же, как при создании коллеги.
  const activeConfigs = useMemo(() => {
    if (!configs || !providers) {
      return [];
    }
    const enabledProviders = new Set(
      providers.filter((provider) => provider.is_enabled && (provider.kind !== 'chatgpt_plan' || (provider.shared_consent && provider.account_connected))).map((provider) => provider.id),
    );
    return configs.filter((config) =>
      isModelActive(config, enabledProviders.has(config.provider_id)),
    );
  }, [configs, providers]);

  useEffect(() => {
    let active = true;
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
    setDisableError(null);
    setDisableDenied(false);
    void (async () => {
      try {
        const [loaded, configList, providerList, revisionList] = await Promise.all([
          client.getColleague(colleagueId),
          client.listModelConfigs().catch(() => null),
          client.listModelProviders().catch(() => null),
          client.listColleagueRevisions(colleagueId).catch((err: unknown) => {
            if (active) {
              setRevisionsError(describeApiError(err, t).message);
            }
            return null;
          }),
        ]);
        if (!active) {
          return;
        }
        setColleague(loaded);
        setConfigs(configList);
        setProviders(providerList);
        setRevisions(revisionList);
        const enabledProviderIds = new Set(
          (providerList ?? [])
            .filter((provider) => provider.is_enabled && (provider.kind !== 'chatgpt_plan' || (provider.shared_consent && provider.account_connected)))
            .map((provider) => provider.id),
        );
        const activeModels = (configList ?? []).filter((config) =>
          isModelActive(config, enabledProviderIds.has(config.provider_id)),
        );
        const currentModelId = loaded.revision?.model_config_id ?? '';
        if (loaded.revision) {
          setRevisionPersona(loaded.revision.persona_text ?? '');
          setRevisionTemperature(temperatureOf(loaded.revision.temperature));
          setRevisionMaxTokens(String(loaded.revision.max_tokens ?? ''));
        }
        setRevisionModel(
          currentModelId && activeModels.some((config) => config.id === currentModelId)
            ? currentModelId
            : (activeModels[0]?.id ?? ''),
        );
        setLoading(false);
      } catch (err) {
        if (!active) {
          return;
        }
        setLoadError(describeApiError(err, t).message);
        setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, colleagueId]);

  // Статистика загружается при открытии вкладки; null — «нет данных».
  useEffect(() => {
    if (tab !== 'cp.tabStats' || stats !== null) {
      return;
    }
    let active = true;
    void (async () => {
      try {
        const loaded = await client.getColleagueStats(colleagueId);
        if (active) {
          setStats(loaded);
          setStatsError(null);
        }
      } catch (err) {
        if (active) {
          setStatsError(describeApiError(err, t).message);
        }
      }
    })();
    return () => {
      active = false;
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

  async function onDisable() {
    setDisabling(true);
    setDisableError(null);
    setDisableDenied(false);
    try {
      await client.disableColleague(colleagueId);
      setDisableOpen(false);
      await refreshAll();
    } catch (err) {
      const described = describeApiError(err, t);
      if (described.code === 'http_403' || described.code === 'insufficient_role') {
        setDisableDenied(true);
      } else {
        setDisableError(described.message);
      }
    } finally {
      setDisabling(false);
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

  const active = colleague.status === 'active';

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
              {active ? t('cp.statusActive') : t('cp.statusDisabled')}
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
          {active ? null : (
            <div className="notice" role="status">
              {t('cp.disabledNote')}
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
              <dd>
                {active ? t('cp.statusActive') : t('cp.statusDisabled')}
              </dd>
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
            {isAdmin && active && colleague.role!=='system_secretary' ? (
              <div className="form-actions">
                <Button variant="danger" onClick={() => setDisableOpen(true)}>
                  {t('cp.disable')}
                </Button>
              </div>
            ) : null}
            {!isAdmin ? <p className="hint">{t('cp.disableDenied')}</p> : null}
            <ErrorBanner message={disableError} />
            {disableDenied ? <ErrorState description={t('cp.disableDenied')} /> : null}
          </section>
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

          {isAdmin ? (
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
                    setToInternalModel(activeConfigs[0]?.id ?? '');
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
                  >
                    <select
                      id="cp-kind-model"
                      value={toInternalModel}
                      onChange={(event) =>
                        setToInternalModel(event.target.value)
                      }
                      required
                    >
                      {activeConfigs.map((config) => (
                        <option key={config.id} value={config.id}>
                          {config.display_name} ({config.model_id})
                        </option>
                      ))}
                    </select>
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
              {!revisionOpen ? (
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
                        hint={activeConfigs.length ? undefined : t('cp.noActiveModels')}
                      >
                        <select
                          id="cp-revision-model"
                          value={revisionModel}
                          onChange={(event) =>
                            setRevisionModel(event.target.value)
                          }
                          required
                        >
                          {activeConfigs.map((config) => (
                            <option key={config.id} value={config.id}>
                              {config.display_name} ({config.model_id})
                            </option>
                          ))}
                        </select>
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
        open={disableOpen}
        onClose={() => setDisableOpen(false)}
        onConfirm={() => void onDisable()}
        title={t('cp.disableTitle')}
        description={t('cp.disableText')}
        confirmLabel={t('cp.disable')}
        cancelLabel={t('common.cancel')}
        danger
        pending={disabling}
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
