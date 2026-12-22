import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { ModelDrawer } from './ModelDrawer';
import { ProviderDrawer } from './ProviderDrawer';
import { ActivitySwitch } from './ActivitySwitch';
import { StatusPill, modelStatus, providerStatus, isModelActive } from './pmStatus';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  Colleague,
  ModelConfig,
  ModelProvider,
  ModelProviderTestResult,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import { Button, EmptyState, ErrorState, LoadingState } from '../../shared/ui';

type RecordedCheck = ModelProviderTestResult & { checkedAt: string };

function recorded(result: ModelProviderTestResult): RecordedCheck {
  return { ...result, checkedAt: new Date().toISOString() };
}

function LastCheck({ result }: { result?: RecordedCheck }) {
  const { t, lang } = useI18n();
  if (!result) return null;
  return (
    <small className="muted">
      <br />{t('models.lastCheck')}{' '}
      <time dateTime={result.checkedAt}>{new Date(result.checkedAt).toLocaleString(lang)}</time>
    </small>
  );
}

interface ProvidersModelsProps {
  /** Incremented by the sticky action bar to request a reload. */
  refreshTick: number;
}

type Tab = 'providers' | 'models';
type ProviderFilter = 'all' | 'off' | 'ok' | 'none' | 'error';
type ModelFilter = 'active' | 'off' | 'all' | 'ok' | 'none' | 'error';

type DrawerState =
  | { kind: 'provider'; providerId: string | null }
  | { kind: 'model'; configId: string | null; presetProviderId: string | null }
  | null;

/**
 * «Провайдеры и модели» (prototype preview_v3): tabs of model
 * providers and model configurations with session-scoped connection tests.
 * Everything shown comes from the real API; unavailability blocks or delays
 * work — no fallback (ADR). API keys are write-only. Providers and configs
 * with personal authorization use their project-scoped controls.
 */
export function ProvidersModelsSection({ refreshTick }: ProvidersModelsProps) {
  const { t } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [providers, setProviders] = useState<ModelProvider[] | null>(null);
  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);
  const [colleaguesError, setColleaguesError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>('providers');
  const [providerQuery, setProviderQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');
  const [modelQuery, setModelQuery] = useState('');
  const [modelFilter, setModelFilter] = useState<ModelFilter>('active');
  const [modelProviderFilter, setModelProviderFilter] = useState('all');

  const [providerTests, setProviderTests] = useState<
    Record<string, RecordedCheck>
  >({});
  const [modelTests, setModelTests] = useState<
    Record<string, RecordedCheck>
  >({});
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
      const updated = await client.patchModelConfig(config.id, {
        is_enabled: next,
      });
      setConfigs((list) =>
        (list ?? []).map((c) => (c.id === updated.id ? updated : c)),
      );
    } catch (err) {
      setToggleError(describeApiError(err, t).message);
    } finally {
      setPendingConfigId(null);
    }
  }

  async function runModelTest(config: ModelConfig) {
    setPendingTestId(config.id);
    try {
      const result = await client.testModelProvider(
        config.provider_id,
        config.model_id,
      );
      setModelTests((currentTests) => ({ ...currentTests, [config.id]: recorded(result) }));
    } catch (err) {
      setModelTests((currentTests) => ({
        ...currentTests,
        [config.id]: {
          checkedAt: new Date().toISOString(),
          ok: false,
          latency_ms: 0,
          operation_id: err instanceof ApiError ? err.operation_id : undefined,
          error_code: describeApiError(err, t).code,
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

  const enabledProviders = (providers ?? []).filter((p) => p.is_enabled && p.kind !== 'chatgpt_plan');

  const filteredProviders = (providers ?? []).filter((provider) => {
    const query = providerQuery.trim().toLowerCase();
    if (
      query &&
      !`${provider.name} ${provider.base_url}`.toLowerCase().includes(query)
    ) {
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
    if (
      query &&
      !`${config.display_name} ${config.model_id}`.toLowerCase().includes(query)
    ) {
      return false;
    }
    if (
      modelProviderFilter !== 'all' &&
      config.provider_id !== modelProviderFilter
    ) {
      return false;
    }
    const active = isModelActive(config, providerById(config.provider_id)?.is_enabled ?? false);
    switch (modelFilter) {
      case 'all':
        return true;
      case 'active':
        return active;
      case 'off':
        return !active;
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

  const drawerProvider =
    drawer?.kind === 'provider' && drawer.providerId
      ? providers?.find((p) => p.id === drawer.providerId) ?? null
      : null;
  const drawerConfig =
    drawer?.kind === 'model' && drawer.configId
      ? configs?.find((c) => c.id === drawer.configId) ?? null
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
            title={
              enabledProviders.length === 0 ? t('models.addModelHint') : undefined
            }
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
          <span className="pm-count">{providers?.length ?? 0}</span>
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

      <div className="pm-toolbar">
        <input
          type="search"
          aria-label={t('models.search')}
          placeholder={tab === 'providers' ? t('models.searchProviders') : t('models.searchModels')}
          value={tab === 'providers' ? providerQuery : modelQuery}
          onChange={(event) =>
            tab === 'providers'
              ? setProviderQuery(event.target.value)
              : setModelQuery(event.target.value)
          }
        />
        {tab === 'models' ? (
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
        ) : null}
        <select
          aria-label={t('models.filterStatus')}
          value={tab === 'providers' ? providerFilter : modelFilter}
          onChange={(event) =>
            tab === 'providers'
              ? setProviderFilter(event.target.value as ProviderFilter)
              : setModelFilter(event.target.value as ModelFilter)
          }
        >
          {tab === 'providers' ? (
            <>
              <option value="all">{t('models.filterAll')}</option>
              <option value="off">{t('models.filterOff')}</option>
            </>
          ) : (
            <>
              <option value="active">{t('models.filterActive')}</option>
              <option value="off">{t('models.filterInactive')}</option>
              <option value="all">{t('models.filterAllModels')}</option>
            </>
          )}
          <option value="ok">
            {tab === 'providers' ? t('models.filterOk') : t('models.filterChecked')}
          </option>
          <option value="none">{t('models.filterNone')}</option>
          <option value="error">{t('models.filterError')}</option>
        </select>
        {tab === 'models' ? (
          <span className="pm-discover">
            <Button disabled title={t('models.discoverNote')} data-testid="pm-discover">
              {t('models.discover')}
            </Button>
            <small>{t('models.discoverNote')}</small>
          </span>
        ) : null}
      </div>

      {tab === 'providers' ? (
        <>
          {providers === null ? (
            <LoadingState label={t('gateway.loading')} />
          ) : filteredProviders.length === 0 ? (
            <div className="panel">
              <EmptyState
                description={providers.length === 0 ? t('models.emptyProviders') : t('models.notFound')}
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
              const connected = providerConfigs.filter((c) =>
                isModelActive(c, provider.is_enabled),
              ).length;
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
                    title={`${providerConfigs.length} / ${connected}`}
                  >
                    {providerConfigs.length} / <b>{connected}</b>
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
            description={configs.length === 0 ? t('models.emptyConfigs') : t('models.notFound')}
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
                  <th>{t('models.colStatus')}</th>
                  <th>{t('models.colActivity')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredConfigs.map((config) => {
                  const provider = providerById(config.provider_id);
                  const providerEnabled = provider?.is_enabled ?? false;
                  const pill = modelStatus(config, providerEnabled, modelTests);
                  const code = modelTests[config.id]?.error_code;
                  const category = code === 'http_401' || code === 'http_403' ? 'models.checkAuth'
                    : code === 'http_404' ? 'models.checkMissing'
                    : code === 'http_429' ? 'models.checkLimit'
                    : code?.includes('timeout') ? 'models.checkTimeout'
                    : 'models.testNotPassed';
                  const users = colleagues
                    ? colleagues.filter(
                        (c) => c.revision?.model_config_id === config.id,
                      )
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
                          <span className="chip accent-chip">
                            {t('models.default')}
                          </span>
                        ) : null}
                      </td>
                      <td>{provider?.name ?? '—'}</td>
                      <td className="pm-context-num">
                        {config.context_window
                          ? config.context_window.toLocaleString('ru-RU')
                          : '—'}
                      </td>
                      <td title={users === null ? t('models.colleaguesUnavailable') : undefined}>
                        {users === null || users.length === 0 ? '—' : users.length}
                      </td>
                      <td data-testid={`config-state-${config.id}`}>
                        {code && pill[0] === 'bad' && <p>{t(category)} · {code}</p>}
                        {modelTests[config.id]?.operation_id && <Link className="link" to={'/logs?operation='+modelTests[config.id].operation_id}>{t('models.testErrorJournal')}</Link>}
                        <StatusPill tone={pill[0]} label={t(pill[1])} />
                        <LastCheck result={modelTests[config.id]} />
                      </td>
                      <td>
                        <div className="pm-model-actions">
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
                          <Button
                            onClick={() => void runModelTest(config)}
                            disabled={
                              !isModelActive(config, providerEnabled) ||
                              pendingTestId === config.id
                            }
                            title={`${t('models.testShort')}: ${config.display_name}`}
                            data-testid={`config-test-${config.id}`}
                          >
                            {t('models.testShort')}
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

      <p className="hint" role="status">
        {t('models.detectNote')}
      </p>

      {drawer?.kind === 'provider' ? (
        <ProviderDrawer
          key={drawer.providerId ?? 'new-provider'}
          provider={drawerProvider}
          configs={configs ?? []}
          tests={providerTests}
          onClose={() => setDrawer(null)}
          onSaved={async () => {
            if (drawer.providerId) {
              const affected = new Set((configs ?? []).filter(c =>
                c.provider_id === drawer.providerId).map(c => c.id));
              setModelTests(previous => Object.fromEntries(
                Object.entries(previous).filter(([id]) => !affected.has(id))));
              setProviderTests(previous => Object.fromEntries(
                Object.entries(previous).filter(([id]) => id !== drawer.providerId)));
            }
            await load();
          }}
          onProviderPatched={(updated) =>
            setProviders(
              (list) =>
                (list ?? []).map((p) => (p.id === updated.id ? updated : p)),
            )
          }
          onConfigPatched={(updated) =>
            setConfigs(
              (list) => (list ?? []).map((c) => (c.id === updated.id ? updated : c)),
            )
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
          providers={(providers ?? []).filter(p => p.kind !== 'chatgpt_plan')}
          testResult={
            drawerConfig ? modelTests[drawerConfig.id] ?? null : null
          }
          tests={modelTests}
          colleagues={colleagues}
          colleaguesError={colleaguesError}
          onClose={() => setDrawer(null)}
          onSaved={async () => {
            if (drawer.configId) {
              setModelTests(previous => Object.fromEntries(
                Object.entries(previous).filter(([id]) => id !== drawer.configId)));
            }
            await Promise.all([load(), loadColleagues()]);
          }}
          onConfigPatched={(updated) =>
            setConfigs(
              (list) => (list ?? []).map((c) => (c.id === updated.id ? updated : c)),
            )
          }
          onTestRecorded={(configId, result) =>
            setModelTests((currentTests) => ({ ...currentTests, [configId]: recorded(result) }))
          }
        />
      ) : null}
    </div>
  );
}
