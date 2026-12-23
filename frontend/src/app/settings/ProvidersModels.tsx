import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { ModelDrawer } from './ModelDrawer';
import { ProviderDrawer } from './ProviderDrawer';
import { ActivitySwitch } from './ActivitySwitch';
import { checkReasonText } from './checkReasons';
import {
  StatusPill,
  modelAvailability,
  providerStatus,
  isModelActive,
} from './pmStatus';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  Colleague,
  ModelConfig,
  ModelConfigCheckResult,
  ModelProvider,
  ModelProviderTestResult,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n, type Language } from '../../i18n';
import { Button, EmptyState, ErrorState, LoadingState } from '../../shared/ui';

type RecordedCheck = ModelProviderTestResult & { checkedAt: string };

function recorded(result: ModelProviderTestResult): RecordedCheck {
  return { ...result, checkedAt: result.checked_at ?? new Date().toISOString() };
}

function LastCheck({ result }: { result?: { checkedAt?: string } }) {
  const { t, lang } = useI18n();
  if (!result?.checkedAt) return null;
  return (
    <small className="muted">
      <br />{t('models.lastCheck')}{' '}
      <time dateTime={result.checkedAt}>{new Date(result.checkedAt).toLocaleString(lang)}</time>
    </small>
  );
}

function durationText(ms: number | undefined, lang: Language): string {
  if (ms === undefined || ms === null) {
    return '';
  }
  if (ms < 1000) {
    return lang === 'ru' ? `${ms} мс` : `${ms} ms`;
  }
  const seconds = (ms / 1000).toLocaleString(lang, { maximumFractionDigits: 2 });
  return lang === 'ru' ? `${seconds} с` : `${seconds} s`;
}

interface ProvidersModelsProps {
  /** Incremented by the sticky action bar to request a reload. */
  refreshTick: number;
}

type Tab = 'providers' | 'models';
type ProviderFilter = 'all' | 'off' | 'ok' | 'none' | 'error';
type ModelFilter = 'all' | 'ok' | 'none' | 'error';

type DrawerState =
  | { kind: 'provider'; providerId: string | null }
  | { kind: 'model'; configId: string | null; presetProviderId: string | null }
  | null;

/** Search and the status filter appear only when there are more than ten items. */
export const SEARCH_THRESHOLD = 10;

export function ProvidersModelsSection({ refreshTick }: ProvidersModelsProps) {
  const { t, lang } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [providers, setProviders] = useState<ModelProvider[] | null>(null);
  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  // All configs including chatgpt_plan ones, for the plan provider card.
  const [allConfigs, setAllConfigs] = useState<ModelConfig[]>([]);
  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);
  const [colleaguesError, setColleaguesError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>('providers');
  const [providerQuery, setProviderQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');
  const [modelQuery, setModelQuery] = useState('');
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [modelProviderFilter, setModelProviderFilter] = useState('all');
  const [onlyActive, setOnlyActive] = useState(false);

  const [providerTests, setProviderTests] = useState<Record<string, RecordedCheck>>({});
  /** Общее состояние доступности: каталог и открытая карточка синхронизированы. */
  const [modelTests, setModelTests] = useState<Record<string, ModelConfigCheckResult>>({});
  const [pendingConfigId, setPendingConfigId] = useState<string | null>(null);
  const [pendingTestId, setPendingTestId] = useState<string | null>(null);

  const [drawer, setDrawer] = useState<DrawerState>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [providerList, configList] = await Promise.all([
        client.listModelProviders(),
        client.listModelConfigs(),
      ]);
      const plans = new Set(
        providerList.filter((p) => p.kind === 'chatgpt_plan').map((p) => p.id),
      );
      setProviders(providerList);
      setAllConfigs(configList);
      setConfigs(configList.filter((c) => !plans.has(c.provider_id)));
    } catch (err) {
      setProviders([]);
      setConfigs([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [client, t]);

  const loadColleagues = useCallback(async () => {
    setColleaguesError(null);
    try {
      setColleagues(await client.listColleagues());
    } catch (err) {
      setColleagues(null);
      setColleaguesError(describeApiError(err, t).message);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  useEffect(() => {
    void loadColleagues();
  }, [loadColleagues, refreshTick]);

  const providerById = useCallback(
    (id: string) => providers?.find((p) => p.id === id) ?? null,
    [providers],
  );

  async function toggleConfig(config: ModelConfig, next: boolean) {
    setPendingConfigId(config.id);
    setToggleError(null);
    try {
      const updated = await client.patchModelConfig(config.id, { is_enabled: next });
      setConfigs((list) => (list ?? []).map((c) => (c.id === updated.id ? updated : c)));
    } catch (err) {
      setToggleError(describeApiError(err, t).message);
    } finally {
      setPendingConfigId(null);
    }
  }

  /**
   * Проверка модели — одна короткая генерация по сохранённой конфигурации,
   * без повторов. Результат заменяет прежний: ошибка гасит прошлый зелёный.
   */
  async function runModelTest(config: ModelConfig) {
    setPendingTestId(config.id);
    try {
      const result = await client.checkModelConfig(config.id);
      setModelTests((current) => ({ ...current, [config.id]: result }));
    } catch (err) {
      setModelTests((current) => ({
        ...current,
        [config.id]: {
          ok: false,
          config_id: config.id,
          checked_at: new Date().toISOString(),
          error_code: describeApiError(err, t).code,
          error_detail: describeApiError(err, t).message,
          operation_id: err instanceof ApiError ? err.operation_id : undefined,
        },
      }));
    } finally {
      setPendingTestId(null);
    }
  }

  function openProvider(providerId: string | null) {
    setDrawer({ kind: 'provider', providerId });
  }

  function openModel(configId: string | null, presetProviderId: string | null = null) {
    setDrawer({ kind: 'model', configId, presetProviderId });
  }

  const enabledProviders = (providers ?? []).filter(
    (p) => p.is_enabled && p.kind !== 'chatgpt_plan',
  );

  // Counts before filtering: the total includes chatgpt_plan providers.
  const totalProviders = providers?.length ?? 0;
  const totalConfigs = configs?.length ?? 0;
  const showProviderSearch = totalProviders > SEARCH_THRESHOLD;
  const showModelSearch = totalConfigs > SEARCH_THRESHOLD;

  const filteredProviders = (providers ?? []).filter((provider) => {
    const query = providerQuery.trim().toLowerCase();
    if (query && !`${provider.name} ${provider.base_url}`.toLowerCase().includes(query)) {
      return false;
    }
    switch (providerFilter) {
      case 'all':
        return true;
      case 'off':
        return !provider.is_enabled;
      case 'ok':
        return provider.is_enabled && providerTests[provider.id]?.ok === true;
      case 'none':
        return provider.is_enabled && !providerTests[provider.id];
      case 'error':
        return (
          provider.is_enabled &&
          !!providerTests[provider.id] &&
          !providerTests[provider.id].ok
        );
    }
  });

  const filteredConfigs = (configs ?? []).filter((config) => {
    const query = modelQuery.trim().toLowerCase();
    if (query && !`${config.display_name} ${config.model_id}`.toLowerCase().includes(query)) {
      return false;
    }
    if (modelProviderFilter !== 'all' && config.provider_id !== modelProviderFilter) {
      return false;
    }
    const active = isModelActive(config, providerById(config.provider_id)?.is_enabled ?? false);
    if (onlyActive && !active) {
      return false;
    }
    // Фильтр доступности: проверено-ок / ошибка / не проверялось.
    switch (modelFilter) {
      case 'all':
        return true;
      case 'ok':
        return modelTests[config.id]?.ok === true;
      case 'none':
        return !modelTests[config.id];
      case 'error':
        return !!modelTests[config.id] && !modelTests[config.id].ok;
    }
  });

  const activeModelCount = (configs ?? []).filter((config) =>
    isModelActive(config, providerById(config.provider_id)?.is_enabled ?? false),
  ).length;

  /** Last saved model check of the chatgpt_plan model (availability on the card). */
  function planModelCheckFor(provider: ModelProvider | null) {
    if (!provider || provider.kind !== 'chatgpt_plan') return null;
    const config = allConfigs.find((c) => c.provider_id === provider.id);
    const result = config ? modelTests[config.id] : undefined;
    return result ? { ok: result.ok, error_code: result.error_code } : null;
  }

  const drawerProvider =
    drawer?.kind === 'provider' && drawer.providerId
      ? providers?.find((p) => p.id === drawer.providerId) ?? null
      : null;
  const drawerConfig =
    drawer?.kind === 'model' && drawer.configId
      ? allConfigs.find((c) => c.id === drawer.configId) ?? null
      : null;

  return (
    <div className="models-section stack">
      {loadError ? <ErrorState description={loadError} /> : null}
      {toggleError ? <ErrorState description={toggleError} /> : null}

      <div className="pm-head">
        <p>{t('models.sectionSubtitle')}</p>
        {tab === 'providers' ? (
          <Button
            variant="primary"
            onClick={() => openProvider(null)}
            data-testid="pm-add-provider"
          >
            {t('models.addProvider')}
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={enabledProviders.length === 0}
            title={enabledProviders.length === 0 ? t('models.addModelHint') : undefined}
            onClick={() => openModel(null, enabledProviders[0]?.id ?? null)}
            data-testid="pm-add-model"
          >
            {t('models.addModel')}
          </Button>
        )}
      </div>

      <div className="pm-tabsline" role="tablist" aria-label={t('models.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'providers'}
          className={tab === 'providers' ? 'active' : ''}
          onClick={() => setTab('providers')}
          data-testid="pm-tab-providers"
        >
          {t('models.providers')}
          <span className="pm-count">{totalProviders}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'models'}
          className={tab === 'models' ? 'active' : ''}
          onClick={() => setTab('models')}
          data-testid="pm-tab-models"
        >
          {t('models.configs')}
          <span className="pm-count">{activeModelCount}</span>
        </button>
      </div>

      {tab === 'providers' ? (
        showProviderSearch ? (
          <div className="pm-toolbar">
            <input
              type="search"
              aria-label={t('models.search')}
              placeholder={t('models.searchProviders')}
              value={providerQuery}
              onChange={(event) => setProviderQuery(event.target.value)}
            />
            <select
              aria-label={t('models.filterStatus')}
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value as ProviderFilter)}
            >
              <option value="all">{t('models.filterAll')}</option>
              <option value="off">{t('models.filterOff')}</option>
              <option value="ok">{t('models.filterOk')}</option>
              <option value="none">{t('models.filterNone')}</option>
              <option value="error">{t('models.filterError')}</option>
            </select>
          </div>
        ) : null
      ) : showModelSearch ? (
        <div className="pm-toolbar">
          <input
            type="search"
            aria-label={t('models.search')}
            placeholder={t('models.searchModelAction')}
            value={modelQuery}
            onChange={(event) => setModelQuery(event.target.value)}
          />
          <select
            aria-label={t('models.filterProvider')}
            value={modelProviderFilter}
            onChange={(event) => setModelProviderFilter(event.target.value)}
          >
            <option value="all">{t('models.filterAllProviders')}</option>
            {(providers ?? []).map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
          <select
            aria-label={t('models.filterAvailability')}
            value={modelFilter}
            onChange={(event) => setModelFilter(event.target.value as ModelFilter)}
          >
            <option value="all">{t('models.filterAllAvailability')}</option>
            <option value="ok">{t('models.filterAvailabilityOk')}</option>
            <option value="error">{t('models.filterAvailabilityError')}</option>
            <option value="none">{t('models.filterAvailabilityNone')}</option>
          </select>
          <label className="pm-check-row pm-only-active">
            <input
              type="checkbox"
              checked={onlyActive}
              onChange={(event) => setOnlyActive(event.target.checked)}
              data-testid="pm-model-only-active"
            />
            <span>{t('models.onlyActive')}</span>
          </label>
        </div>
      ) : null}

      {tab === 'providers' ? (
        <>
          {providers === null ? (
            <LoadingState label={t('gateway.loading')} />
          ) : filteredProviders.length === 0 ? (
            <div className="panel">
              <EmptyState
                description={
                  providers.length === 0 ? t('models.emptyProviders') : t('models.notFound')
                }
              />
            </div>
          ) : (
            <div className="panel pm-provider-list" data-testid="pm-provider-list">
              <div className="pm-provider-list-head">
                <span>{t('models.provider')}</span>
                <span>{t('models.listHeadModels')}</span>
                <span>{t('models.listHeadAvailability')}</span>
              </div>
              {filteredProviders.map((provider) => {
                const providerConfigs = (configs ?? []).filter(
                  (c) => c.provider_id === provider.id,
                );
                const total = provider.models_total ?? providerConfigs.length;
                const active = provider.models_enabled ??
                  providerConfigs.filter((c) => c.is_enabled).length;
                const pill = providerStatus(provider, providerTests);
                return (
                  <button
                    type="button"
                    key={provider.id}
                    className="pm-provider-list-row"
                    onClick={() => openProvider(provider.id)}
                    data-testid={`provider-row-${provider.id}`}
                  >
                    <span className="pm-provider-name">{provider.name}</span>
                    <span
                      className="pm-provider-count"
                      data-testid={`provider-count-${provider.id}`}
                      title={t('models.countTitle')
                        .replace('{enabled}', String(active))
                        .replace('{total}', String(total))}
                    >
                      {t('models.countOf')
                        .replace('{enabled}', String(active))
                        .replace('{total}', String(total))}
                    </span>
                    <span
                      className="pm-provider-list-status"
                      data-testid={`provider-state-${provider.id}`}
                    >
                      <StatusPill tone={pill[0]} label={t(pill[1])} />
                      <LastCheck result={providerTests[provider.id]} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      ) : configs === null ? (
        <LoadingState label={t('gateway.loading')} />
      ) : filteredConfigs.length === 0 ? (
        <div className="panel">
          <EmptyState
            description={
              configs.length === 0 ? t('models.emptyConfigs') : t('models.notFound')
            }
          />
        </div>
      ) : (
        <div className="panel pm-model-list" data-testid="pm-model-list">
          <div className="pm-table-scroll">
            <table className="pm-model-table">
              <thead>
                <tr>
                  <th>{t('models.colModel')}</th>
                  <th>{t('models.provider')}</th>
                  <th>{t('models.colContext')}</th>
                  <th>{t('models.colColleagues')}</th>
                  <th>{t('models.colActivity')}</th>
                  <th>{t('models.colAvailability')}</th>
                  <th>{t('models.colCheck')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredConfigs.map((config) => {
                  const provider = providerById(config.provider_id);
                  const providerEnabled = provider?.is_enabled ?? false;
                  const testResult = modelTests[config.id];
                  const [tone, label] = modelAvailability(config, modelTests);
                  const pending = pendingTestId === config.id;
                  const code = testResult?.error_code;
                  const users = colleagues
                    ? colleagues.filter((c) => c.revision?.model_config_id === config.id)
                    : null;
                  return (
                    <tr key={config.id} data-testid={`model-row-${config.id}`}>
                      <td>
                        <button
                          type="button"
                          className="pm-model-title"
                          title={config.model_id}
                          onClick={() => openModel(config.id)}
                        >
                          {config.display_name}
                        </button>
                        {config.is_default ? (
                          <span className="chip accent-chip">{t('models.default')}</span>
                        ) : null}
                      </td>
                      <td>{provider?.name ?? '—'}</td>
                      <td className="pm-context-num">
                        {config.context_window
                          ? config.context_window.toLocaleString(lang)
                          : '—'}
                      </td>
                      <td
                        title={
                          users === null ? t('models.colleaguesUnavailable') : undefined
                        }
                      >
                        {users === null || users.length === 0 ? '—' : users.length}
                      </td>
                      <td data-testid={`config-activity-${config.id}`}>
                        <ActivitySwitch
                          checked={config.is_enabled}
                          pending={pendingConfigId === config.id}
                          disabled={!providerEnabled}
                          ariaLabel={t('models.activityOf').replace(
                            '{name}',
                            config.display_name,
                          )}
                          testId={`config-toggle-${config.id}`}
                          onChange={(next) => void toggleConfig(config, next)}
                        />
                      </td>
                      <td data-testid={`config-state-${config.id}`}>
                        {pending ? (
                          <StatusPill tone="wait" label={t('models.testingModel')} />
                        ) : (
                          <StatusPill tone={tone} label={t(label)} />
                        )}
                        {code && !pending ? (
                          <p className="pm-avail-reason" data-testid={`config-reason-${config.id}`}>
                            {checkReasonText(code, t)} · {code}
                          </p>
                        ) : null}
                        {testResult?.checked_at && !pending ? (
                          <LastCheck
                            result={{ checkedAt: testResult.checked_at }}
                          />
                        ) : null}
                        {testResult?.duration_ms !== undefined && !pending ? (
                          <small className="muted" data-testid={`config-duration-${config.id}`}>
                            {' '}
                            · {durationText(testResult.duration_ms, lang)}
                          </small>
                        ) : null}
                        {testResult?.operation_id && !pending ? (
                          <Link
                            className="link"
                            to={'/logs?operation=' + testResult.operation_id}
                          >
                            {t('models.testErrorJournal')}
                          </Link>
                        ) : null}
                      </td>
                      <td>
                        <div className="pm-model-actions">
                          <Button
                            onClick={() => void runModelTest(config)}
                            disabled={
                              !isModelActive(config, providerEnabled) || pending
                            }
                            title={t('models.testWarnShort')}
                            data-testid={`config-test-${config.id}`}
                          >
                            {pending ? t('models.testingModel') : t('models.testAction')}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {drawer?.kind === 'provider' ? (
        <ProviderDrawer
          key={drawer.providerId ?? 'new-provider'}
          provider={drawerProvider}
          configs={allConfigs}
          tests={providerTests}
          planModelCheck={planModelCheckFor(drawerProvider)}
          onClose={() => setDrawer(null)}
          onSaved={async () => {
            if (drawer.providerId) {
              const affected = new Set(
                (configs ?? [])
                  .filter((c) => c.provider_id === drawer.providerId)
                  .map((c) => c.id),
              );
              setModelTests((previous) =>
                Object.fromEntries(
                  Object.entries(previous).filter(([id]) => !affected.has(id)),
                ),
              );
              setProviderTests((previous) =>
                Object.fromEntries(
                  Object.entries(previous).filter(([id]) => id !== drawer.providerId),
                ),
              );
            }
            await load();
          }}
          onProviderPatched={(updated) =>
            setProviders((list) => (list ?? []).map((p) => (p.id === updated.id ? updated : p)))
          }
          onConfigPatched={(updated) =>
            setConfigs((list) => (list ?? []).map((c) => (c.id === updated.id ? updated : c)))
          }
          onTestRecorded={(providerId, result) =>
            setProviderTests((currentTests) => ({
              ...currentTests,
              [providerId]: recorded(result),
            }))
          }
          onOpenNewModel={(providerId) => openModel(null, providerId)}
          onOpenConfig={(config) => openModel(config.id)}
        />
      ) : null}

      {drawer?.kind === 'model' ? (
        <ModelDrawer
          key={drawer.configId ?? `new-model-${drawer.presetProviderId ?? 'any'}`}
          config={drawerConfig}
          presetProviderId={drawer.presetProviderId}
          providers={providers ?? []}
          testResult={drawerConfig ? modelTests[drawerConfig.id] ?? null : null}
          colleagues={colleagues}
          colleaguesError={colleaguesError}
          onClose={() => setDrawer(null)}
          onSaved={async () => {
            if (drawer.configId) {
              setModelTests((previous) =>
                Object.fromEntries(
                  Object.entries(previous).filter(([id]) => id !== drawer.configId),
                ),
              );
            }
            await Promise.all([load(), loadColleagues()]);
          }}
          onConfigPatched={(updated) =>
            setConfigs((list) => (list ?? []).map((c) => (c.id === updated.id ? updated : c)))
          }
          onTestRecorded={(configId, result) =>
            setModelTests((currentTests) => ({
              ...currentTests,
              [configId]: result,
            }))
          }
        />
      ) : null}
    </div>
  );
}
