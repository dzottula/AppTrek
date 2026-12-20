import { useState } from 'react';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  ModelConfig,
  ModelProvider,
  ModelProviderCreateRequest,
  ModelProviderTestResult,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n, type Language, type TranslationKey } from '../../i18n';
import { Button, ConfirmDialog, useToast } from '../../shared/ui';
import { ActivitySwitch } from './ActivitySwitch';
import { SettingsDrawer } from './SettingsDrawer';
import {
  isValidBaseUrl,
  providerStatus,
  StatusPill,
  type ProviderTestMap,
} from './pmStatus';

interface ProviderDrawerProps {
  /** null → new provider. */
  provider: ModelProvider | null;
  configs: ModelConfig[];
  tests: ProviderTestMap;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onProviderPatched: (provider: ModelProvider) => void;
  onConfigPatched: (config: ModelConfig) => void;
  onTestRecorded: (providerId: string, result: ModelProviderTestResult) => void;
  onOpenNewModel: (providerId: string) => void;
  onOpenConfig: (config: ModelConfig) => void;
}

type CatalogFilter = 'all' | 'active' | 'inactive';

/** «Найдено N моделей» с русской плюрализацией; en — обычное множественное. */
function modelsFoundText(
  count: number,
  lang: Language,
  t: (key: TranslationKey) => string,
): string {
  let key: TranslationKey;
  if (lang === 'ru') {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) {
      key = 'models.modelsFoundOne';
    } else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      key = 'models.modelsFoundFew';
    } else {
      key = 'models.modelsFoundMany';
    }
  } else {
    key = count === 1 ? 'models.modelsFoundOne' : 'models.modelsFoundMany';
  }
  return t(key).replace('{count}', String(count));
}

/**
 * Provider editor (prototype «Настройки провайдера»). The master switch
 * patches an existing provider immediately; the form fields below are
 * disabled while the connection is off. API keys stay write-only.
 */
export function ProviderDrawer({
  provider,
  configs,
  tests,
  onClose,
  onSaved,
  onProviderPatched,
  onConfigPatched,
  onTestRecorded,
  onOpenNewModel,
  onOpenConfig,
}: ProviderDrawerProps) {
  const { t, lang } = useI18n();
  const { notify } = useToast();
  const client: AppTrekApiClient = useApiClient();

  const [current, setCurrent] = useState<ModelProvider | null>(provider);
  const [name, setName] = useState(provider?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(provider?.base_url ?? '');
  const [apiKey, setApiKey] = useState('');
  const [deleteKey, setDeleteKey] = useState(false);
  const [timeoutSeconds, setTimeoutSeconds] = useState(
    String(provider?.timeout_seconds ?? 30),
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState(
    String(provider?.max_output_tokens ?? 1024),
  );
  const [newEnabled, setNewEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>('all');
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [pendingConfigId, setPendingConfigId] = useState<string | null>(null);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);

  const enabled = provider ? (current?.is_enabled ?? false) : newEnabled;

  const dirty = provider
    ? name !== provider.name ||
      baseUrl !== provider.base_url ||
      timeoutSeconds !== String(provider.timeout_seconds) ||
      maxOutputTokens !== String(provider.max_output_tokens) ||
      apiKey.trim() !== '' ||
      deleteKey
    : name !== '' ||
      baseUrl !== '' ||
      apiKey.trim() !== '' ||
      timeoutSeconds !== '30' ||
      maxOutputTokens !== '1024' ||
      !newEnabled;

  function validate(): string | null {
    if (!name.trim()) {
      return t('models.errName');
    }
    if (!isValidBaseUrl(baseUrl.trim())) {
      return t('models.errUrl');
    }
    const timeout = Number(timeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
      return t('models.errTimeout');
    }
    const maxTokens = Number(maxOutputTokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 200000) {
      return t('models.errMaxTokens');
    }
    return null;
  }

  /** Only one editor is open at a time; leaving with a dirty form asks first. */
  function navigate(action: () => void) {
    if (dirty) {
      setPendingNav(() => action);
      return;
    }
    action();
  }

  async function toggleEnabled(next: boolean) {
    if (!provider) {
      setNewEnabled(next);
      return;
    }
    setToggling(true);
    setError(null);
    try {
      const updated = await client.patchModelProvider(provider.id, {
        is_enabled: next,
      });
      setCurrent(updated);
      onProviderPatched(updated);
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setToggling(false);
    }
  }

  async function save() {
    const validationError = validate();
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (provider) {
        const patch: Record<string, unknown> = {};
        if (name.trim() !== provider.name) {
          patch.name = name.trim();
        }
        if (baseUrl.trim() !== provider.base_url) {
          patch.base_url = baseUrl.trim();
        }
        if (Number(timeoutSeconds) !== provider.timeout_seconds) {
          patch.timeout_seconds = Number(timeoutSeconds);
        }
        if (Number(maxOutputTokens) !== provider.max_output_tokens) {
          patch.max_output_tokens = Number(maxOutputTokens);
        }
        if (apiKey.trim()) {
          patch.api_key = apiKey.trim();
        } else if (deleteKey) {
          patch.api_key = null;
        }
        if (Object.keys(patch).length > 0) {
          await client.patchModelProvider(provider.id, patch);
        }
        setApiKey('');
        setDeleteKey(false);
        await onSaved();
        onClose();
      } else {
        const body: ModelProviderCreateRequest = {
          name: name.trim(),
          base_url: baseUrl.trim(),
          timeout_seconds: Number(timeoutSeconds),
          max_output_tokens: Number(maxOutputTokens),
        };
        if (apiKey.trim()) {
          body.api_key = apiKey.trim();
        }
        const created = await client.createModelProvider(body);
        await onSaved();
        if (!newEnabled) {
          await client.patchModelProvider(created.id, { is_enabled: false });
          await onSaved();
        }
        setApiKey('');
        onClose();
      }
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    if (!provider) {
      return;
    }
    setTesting(true);
    try {
      const result = await client.testModelProvider(provider.id);
      onTestRecorded(provider.id, result);
      if (result.ok) {
        const discovered = result.models_discovered;
        notify(
          <>
            <span className="toast-line">
              {`${t('models.testPassed')} · ${result.latency_ms} ms`}
            </span>
            {discovered !== undefined ? (
              <span className="toast-detail">{modelsFoundText(discovered, lang, t)}</span>
            ) : null}
          </>,
          { tone: 'success', timeout: 4000 },
        );
      } else {
        notify(`${t('models.testFail')} · ${result.error_code ?? ''}`, {
          tone: 'error',
          timeout: 4000,
        });
      }
    } catch (err) {
      onTestRecorded(provider.id, {
        ok: false,
        latency_ms: 0,
        error_code: describeApiError(err, t).code,
      });
      notify(describeApiError(err, t).message, { tone: 'error', timeout: 4000 });
    } finally {
      setTesting(false);
    }
  }

  async function deleteProvider() {
    if (!provider) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await client.deleteModelProvider(provider.id);
      setConfirmDelete(false);
      await onSaved();
      onClose();
    } catch (err) {
      setConfirmDelete(false);
      setError(describeApiError(err, t).message);
    } finally {
      setDeleting(false);
    }
  }

  async function toggleCatalogConfig(config: ModelConfig, next: boolean) {
    setPendingConfigId(config.id);
    setCatalogError(null);
    try {
      const updated = await client.patchModelConfig(config.id, {
        is_enabled: next,
      });
      onConfigPatched(updated);
    } catch (err) {
      setCatalogError(describeApiError(err, t).message);
    } finally {
      setPendingConfigId(null);
    }
  }

  const providerConfigs = configs.filter((c) => c.provider_id === provider?.id);
  const query = catalogQuery.trim().toLowerCase();
  const catalog = providerConfigs.filter(
    (c) =>
      `${c.display_name} ${c.model_id}`.toLowerCase().includes(query) &&
      (catalogFilter === 'all' ||
        (catalogFilter === 'active' ? c.is_enabled : !c.is_enabled)),
  );
  const activeCount = providerConfigs.filter((c) => c.is_enabled).length;

  const pill = provider ? providerStatus(current ?? provider, tests) : null;

  return (
    <SettingsDrawer
      labelledBy="pm-provider-title"
      title={provider ? t('models.providerEditor') : t('models.newProvider')}
      subtitle={provider ? <span>{provider.name}</span> : <span>{t('models.providerSubtitle')}</span>}
      statusPill={
        pill && current ? <StatusPill tone={pill[0]} label={t(pill[1])} /> : null
      }
      leftActions={
        <>
          <Button
            onClick={() => void runTest()}
            disabled={!provider || !enabled || testing}
            data-testid="pm-provider-test"
          >
            {testing ? t('models.testing') : t('models.test')}
          </Button>
          {provider ? (
            <Button
              variant="danger"
              onClick={() => setConfirmDelete(true)}
              data-testid="pm-provider-delete"
            >
              {t('models.delete')}
            </Button>
          ) : null}
        </>
      }
      onSave={() => void save()}
      savePending={saving}
      dirty={dirty}
      error={error}
      onClose={onClose}
    >
      <div className="pm-master-switch">
        <div>
          <b>{t('models.masterConnection')}</b>
          <small>{t('models.masterConnectionHelp')}</small>
        </div>
        <ActivitySwitch
          checked={enabled}
          pending={toggling}
          ariaLabel={t('models.masterConnectionAria')}
          testId="pm-master-provider"
          onChange={(next) => void toggleEnabled(next)}
        />
      </div>

      {provider && !enabled ? (
        <p className="notice pm-block-note">{t('models.disabledNote')}</p>
      ) : null}

      <fieldset
        className="pm-settings-fields"
        disabled={provider ? !enabled : false}
      >
        <div className="pm-form-grid">
          <div className="pm-field">
            <label htmlFor="pm-provider-name">{t('models.providerName')}</label>
            <input
              id="pm-provider-name"
              type="text"
              value={name}
              maxLength={200}
              placeholder="AI-сервер"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="pm-field">
            <label htmlFor="pm-provider-kind">{t('models.kindLabel')}</label>
            <select id="pm-provider-kind" disabled>
              <option value="openai_compatible">OpenAI-compatible</option>
            </select>
            <small>{t('models.kindHelp')}</small>
          </div>
        </div>
        <div className="pm-field">
          <label htmlFor="pm-provider-url">{t('models.baseUrl')}</label>
          <input
            id="pm-provider-url"
            type="url"
            value={baseUrl}
            maxLength={500}
            placeholder="http://ai-server:8000/v1"
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          <small>{t('models.baseUrlHelp')}</small>
        </div>
        <div className="pm-field">
          <label htmlFor="pm-provider-key">{t('models.apiKey')}</label>
          <input
            id="pm-provider-key"
            type="password"
            autoComplete="new-password"
            placeholder={provider ? t('models.apiKeyKeep') : t('models.apiKeyOptional')}
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              if (event.target.value) {
                setDeleteKey(false);
              }
            }}
          />
          <small>
            {provider?.has_api_key && !deleteKey && !apiKey.trim()
              ? `${t('models.keySavedPrefix')} ${provider.masked_api_key ?? '—'}`
              : t('models.keyNotSet')}
          </small>
        </div>
        {provider?.has_api_key ? (
          <div className="pm-field pm-check-row">
            <label htmlFor="pm-delete-key">
              <input
                id="pm-delete-key"
                type="checkbox"
                checked={deleteKey}
                disabled={!!apiKey.trim()}
                onChange={(event) => {
                  if (event.target.checked) {
                    setConfirmDeleteKey(true);
                  } else {
                    setDeleteKey(false);
                  }
                }}
              />
              <span>{t('models.deleteKey')}</span>
            </label>
          </div>
        ) : null}
        <details className="pm-advanced">
          <summary>{t('models.advanced')}</summary>
          <div className="pm-form-grid">
            <div className="pm-field">
              <label htmlFor="pm-provider-timeout">{t('models.timeout')}</label>
              <input
                id="pm-provider-timeout"
                type="number"
                min={1}
                max={600}
                value={timeoutSeconds}
                onChange={(event) => setTimeoutSeconds(event.target.value)}
              />
            </div>
            <div className="pm-field">
              <label htmlFor="pm-provider-tokens">{t('models.maxTokens')}</label>
              <input
                id="pm-provider-tokens"
                type="number"
                min={1}
                max={200000}
                value={maxOutputTokens}
                onChange={(event) => setMaxOutputTokens(event.target.value)}
              />
            </div>
          </div>
        </details>

        {provider ? (
          <div className="pm-connection-models">
            <div className="row-head">
              <h3>{t('models.connectionModels')}</h3>
              <div className="pm-models-actions">
                <Button
                  variant="ghost"
                  onClick={() => void runTest()}
                  disabled={!enabled || testing}
                  data-testid="pm-refresh-models"
                >
                  {t('models.refreshModels')}
                </Button>
                <Button
                  onClick={() => navigate(() => onOpenNewModel(provider.id))}
                  disabled={!enabled}
                  data-testid="pm-add-model-from-provider"
                >
                  {t('models.addManually')}
                </Button>
              </div>
            </div>
            <div className="pm-toolbar">
              <input
                type="search"
                aria-label={t('models.search')}
                placeholder={t('models.searchModels')}
                value={catalogQuery}
                onChange={(event) => setCatalogQuery(event.target.value)}
              />
              <select
                aria-label={t('models.filterStatus')}
                value={catalogFilter}
                onChange={(event) => setCatalogFilter(event.target.value as CatalogFilter)}
              >
                <option value="all">{t('models.filterAll')}</option>
                <option value="active">{t('models.filterActive')}</option>
                <option value="inactive">{t('models.filterInactive')}</option>
              </select>
            </div>
            {catalogError ? (
              <p className="notice" role="alert">
                {catalogError}
              </p>
            ) : null}
            {providerConfigs.length === 0 ? (
              <p className="muted">{t('models.catalogEmptyNew')}</p>
            ) : (
              <>
                <div className="pm-catalog-scroll">
                  <table className="pm-compact-catalog">
                    <thead>
                      <tr>
                        <th>{t('models.modelId')}</th>
                        <th>{t('models.colActivity')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {catalog.map((config) => (
                        <tr key={config.id}>
                          <td>
                            <button
                              type="button"
                              className="pm-model-title"
                              title={`${config.display_name} · ${config.model_id}`}
                              onClick={() => navigate(() => onOpenConfig(config))}
                            >
                              {config.model_id}
                            </button>
                          </td>
                          <td>
                            <ActivitySwitch
                              checked={config.is_enabled}
                              pending={pendingConfigId === config.id}
                              disabled={!enabled}
                              ariaLabel={t('models.activityOf').replace(
                                '{name}',
                                config.display_name,
                              )}
                              testId={`config-toggle-${config.id}`}
                              onChange={(next) => void toggleCatalogConfig(config, next)}
                            />
                          </td>
                        </tr>
                      ))}
                      {catalog.length === 0 ? (
                        <tr>
                          <td colSpan={2} className="pm-empty-cell">
                            {t('models.catalogEmpty')}
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
                <p className="pm-catalog-note">
                  {t('models.catalogNote')
                    .replace('{active}', String(activeCount))
                    .replace('{total}', String(providerConfigs.length))
                    .replace('{shown}', String(catalog.length))}
                </p>
              </>
            )}
          </div>
        ) : (
          <p className="notice">{t('models.newProviderNote')}</p>
        )}
      </fieldset>

      <ConfirmDialog
        open={pendingNav !== null}
        onClose={() => setPendingNav(null)}
        onConfirm={() => {
          const action = pendingNav;
          setPendingNav(null);
          action?.();
        }}
        title={t('models.dirtyTitle')}
        confirmLabel={t('models.dirtyConfirm')}
        cancelLabel={t('common.cancel')}
        danger
      />
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => void deleteProvider()}
        title={t('models.deleteProviderTitle')}
        description={
          provider
            ? `${provider.name}: ${t('models.deleteProviderText')}`
            : undefined
        }
        confirmLabel={t('models.confirmDelete')}
        cancelLabel={t('common.cancel')}
        danger
        pending={deleting}
      />
      <ConfirmDialog
        open={confirmDeleteKey}
        onClose={() => setConfirmDeleteKey(false)}
        onConfirm={() => {
          setDeleteKey(true);
          setConfirmDeleteKey(false);
        }}
        title={t('models.deleteKeyTitle')}
        description={t('models.deleteKeyText')}
        confirmLabel={t('models.confirmDelete')}
        cancelLabel={t('common.cancel')}
        danger
      />
    </SettingsDrawer>
  );
}

