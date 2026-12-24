import { ApiError } from '../../api/client';
import { useState } from 'react';
import { ChatPlanFields } from './ChatPlanCard';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  ModelAuthMethod,
  ModelConfig,
  ModelProvider,
  ModelProviderCreateRequest,
  ModelProviderDraftTestRequest,
  ModelProviderTestResult,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n, type Language, type TranslationKey } from '../../i18n';
import { Link } from 'react-router-dom';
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
  initialModels?: boolean;
  onConnected: (id: string) => Promise<void>;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onProviderPatched: (provider: ModelProvider) => void;
  onConfigPatched: (config: ModelConfig) => void;
  onTestRecorded: (providerId: string, result: ModelProviderTestResult) => void;
  onOpenNewModel: (providerId: string) => void;
  onOpenConfig: (config: ModelConfig) => void;
}

type CatalogFilter = 'all' | 'active';
type Tab = 'settings' | 'models';

const KINDS: string[] = [
  'openai_compatible',
  'openai_responses',
  'anthropic_messages',
];

/** Authorization methods supported for a given API type (server contract). */
export function authMethodsForKind(kind: string): ModelAuthMethod[] {
  if (kind === 'openai_responses') return ['api_key', 'account'];
  if (kind === 'chatgpt_plan') return ['account'];
  if (kind === 'openai_compatible') return ['none', 'api_key'];
  return ['api_key'];
}

const AUTH_LABEL: Record<ModelAuthMethod, TranslationKey> = {
  none: 'models.authNone',
  api_key: 'models.authApiKey',
  account: 'models.authAccount',
};

/** «Добавлено N моделей» с русской плюрализацией; en — обычное множественное. */
function refreshAddedText(
  count: number,
  lang: Language,
  t: (key: TranslationKey) => string,
): string {
  let key: TranslationKey;
  if (lang === 'ru') {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) {
      key = 'models.refreshAddedOne';
    } else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      key = 'models.refreshAddedFew';
    } else {
      key = 'models.refreshAddedMany';
    }
  } else {
    key = count === 1 ? 'models.refreshAddedOne' : 'models.refreshAddedMany';
  }
  return t(key).replace('{count}', String(count));
}

/**
 * Provider editor: «Настройки» and «Модели (N)» tabs. The master switch
 * patches an existing provider immediately and is available for the
 * chatgpt_plan provider too (pause keeps the authorization). API keys stay
 * write-only: an empty field keeps the saved key, a new value replaces it.
 */
export function ProviderDrawer({
  provider,
  configs,
  tests,
  initialModels, onConnected,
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
  const [feedback, setFeedback] = useState('');
  const client: AppTrekApiClient = useApiClient();

  const personal = provider?.kind === 'chatgpt_plan';
  const [current, setCurrent] = useState<ModelProvider | null>(provider);
  const [tab, setTab] = useState<Tab>(initialModels ? 'models' : 'settings');
  const [name, setName] = useState(provider?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(personal ? 'https://api.openai.com/v1' : provider?.base_url ?? '');
  const [kind, setKind] = useState<string>(
    personal ? 'openai_responses' : provider?.kind ?? 'openai_compatible',
  );
  const [authMethod, setAuthMethod] = useState<ModelAuthMethod>(
    initialAuthMethod(provider),
  );
  const [locked, setLocked] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [timeoutSeconds, setTimeoutSeconds] = useState(
    String(provider?.timeout_seconds ?? 30),
  );
  const [newEnabled, setNewEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>('all');
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [pendingConfigId, setPendingConfigId] = useState<string | null>(null);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);

  const enabled = provider ? (current?.is_enabled ?? false) : newEnabled;
  const supportedMethods = authMethodsForKind(kind);
  const effectiveAuth = supportedMethods.includes(authMethod) ? authMethod : supportedMethods[0];
  const isAccount = effectiveAuth === 'account';
  const needsKey = effectiveAuth === 'api_key';
  // Do not silently transfer credentials or project grants across protocols.
  const switching = !!provider && isAccount !== personal;

  const [inheritLimit, setInheritLimit] = useState(false);
  const timeoutValue = Number(timeoutSeconds);
  const timeoutValid =
    Number.isInteger(timeoutValue) && timeoutValue >= 1 && timeoutValue <= 600;
  const draftTestReady = !switching && (isAccount ? !!provider : isValidBaseUrl(baseUrl.trim())) && timeoutValid;

  const dirty = provider
    ? switching || inheritLimit || (!personal && kind !== provider.kind) ||
      (!personal && effectiveAuth !== initialAuthMethod(provider)) ||
      name !== provider.name ||
      (!isAccount && baseUrl !== provider.base_url) ||
      timeoutSeconds !== String(provider.timeout_seconds) ||
      apiKey.trim() !== ''
    : name !== '' ||
      baseUrl !== '' ||
      apiKey.trim() !== '' ||
      timeoutSeconds !== '30' ||
      !newEnabled;

  function validate(): string | null {
    if (!name.trim()) return t('models.errName');
    if (!isAccount && !isValidBaseUrl(baseUrl.trim())) return t('models.errUrl');
    const timeout = Number(timeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
      return t('models.errTimeout');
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

  /** The base address changed but no new key was entered: the key is not reused. */
  const baseUrlChangedWithKey =
    !!provider && provider.has_api_key && (baseUrl.trim() !== provider.base_url || provider.kind !== kind) && !apiKey.trim();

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
        if (inheritLimit) patch.max_output_tokens = null;
        if (personal && !isAccount) {
          patch.switch_to_key = true;
          patch.kind = kind;
          patch.base_url = baseUrl.trim();
        }
        if (effectiveAuth === 'none' && provider.has_api_key) patch.api_key = null;
        if (!personal && kind !== provider.kind) patch.kind = kind as ModelProviderCreateRequest['kind'];
        if (name.trim() !== provider.name) patch.name = name.trim();
        if (!isAccount && baseUrl.trim() !== provider.base_url) patch.base_url = baseUrl.trim();
        if (Number(timeoutSeconds) !== provider.timeout_seconds) {
          patch.timeout_seconds = Number(timeoutSeconds);
        }
        if (needsKey && apiKey.trim()) {
          patch.api_key = apiKey.trim();
        }
        if (Object.keys(patch).length > 0) {
          await client.patchModelProvider(provider.id, patch);
        }
        setApiKey('');
        await onSaved();
        onClose();
      } else {
        const body: ModelProviderCreateRequest = {
          kind: kind as Exclude<ModelProviderCreateRequest['kind'], undefined>,
          name: name.trim(),
          base_url: baseUrl.trim(),
          timeout_seconds: Number(timeoutSeconds),
        };
        if (apiKey.trim() && needsKey) body.api_key = apiKey.trim();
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
      const described = describeApiError(err, t);
      if (described.code === 'reenter_api_key') {
        setError(t('models.reenterKey'));
      } else {
        setError(described.message);
      }
    } finally {
      setSaving(false);
    }
  }

  /** Connection check without generation; nothing is generated on success. */
  async function runTest() {
    if (!isAccount && !isValidBaseUrl(baseUrl.trim())) {
      setError(t('models.errUrl'));
      return;
    }
    const timeout = Number(timeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
      setError(t('models.errTimeout'));
      return;
    }
    if (provider && (!dirty || personal)) {
      // Saved provider as is: no form fields leave the browser.
      setTesting(true);
      setError(null);
      try {
        const result = await client.testModelProvider(provider.id);
        onTestRecorded(provider.id, result);
        showProviderTestResult(result);
      } catch (err) {
        onTestRecorded(provider.id, {
          ok: false,
          latency_ms: 0,
          error_code: describeApiError(err, t).code,
        });
        notifyTestFailure(err);
      } finally {
        setTesting(false);
      }
      return;
    }
    const body: ModelProviderDraftTestRequest = {
      ...(kind !== (provider?.kind ?? 'openai_compatible')
        ? { kind: kind as ModelProviderDraftTestRequest['kind'] }
        : {}),
      base_url: baseUrl.trim(),
      timeout_seconds: timeout,
    };
    if (effectiveAuth === 'none' && provider?.has_api_key) {
      body.api_key = null;
    } else if (apiKey.trim()) {
      body.api_key = apiKey.trim();
    } else if (provider?.has_api_key && baseUrl.trim() !== provider.base_url) {
      // Never send the old key to a new recipient.
      setError(t('models.reenterKey'));
      return;
    }
    if (provider) body.provider_id = provider.id;
    setTesting(true);
    setError(null);
    try {
      const result = await client.testModelProviderDraft(body);
      if (provider) onTestRecorded(provider.id, result);
      showProviderTestResult(result);
    } catch (err) {
      if (err instanceof ApiError && err.reason_code === 'reenter_api_key') {
        setError(t('models.reenterKey'));
        return;
      }
      if (provider) {
        onTestRecorded(provider.id, {
          ok: false,
          latency_ms: 0,
          error_code: describeApiError(err, t).code,
        });
      }
      notifyTestFailure(err);
    } finally {
      setTesting(false);
    }
  }

  function found(count: number) {
    if (lang !== 'ru') return count + (count === 1 ? ' model found' : ' models found');
    const noun = {one: 'модель', few: 'модели', many: 'моделей', other: 'моделей', zero: 'моделей', two: 'модели'}[new Intl.PluralRules('ru').select(count)];
    return 'Найдено ' + count + ' ' + noun;
  }

  function showProviderTestResult(result: ModelProviderTestResult) {
    if (result.ok) {
      const discovered = result.models_discovered;
      setFeedback([lang==='ru'?'Подключение проверено':'Connection checked',
        result.latency_ms.toLocaleString(lang,{maximumFractionDigits:2})+(lang==='ru'?' мс':' ms'),
        typeof discovered==='number'?found(discovered):null].filter(Boolean).join(' · '));
      notify(
        <>
          <span className="toast-line">
            {`${t('models.testPassed')} · ${result.latency_ms.toLocaleString(lang, {maximumFractionDigits: 2})} ${lang === 'ru' ? 'мс' : 'ms'}`}
          </span>
          {typeof discovered === 'number' ? (
            <span className="toast-detail">
              {found(discovered)}
            </span>
          ) : null}
        </>,
        { tone: 'success', timeout: 4000 },
      );
      return;
    }
    const code = result.error_code;
    setFeedback((lang==='ru'?'Подключение · ':'Connection · ')+t('models.testFail')+' · '+(code??'—'));
    const friendly =
      code === 'free_check_unavailable'
        ? t('models.freeCheckUnavailable')
        : code === 'auth_failed'
          ? t('models.testAuthFailed')
          : code === 'access_denied'
            ? t('models.testAccessDenied')
            : result.error_detail?.trim();
    notify(
      <>
        <span className="toast-line">
          {`${t('models.testFail')} · ${code ?? ''}`}
        </span>
        {friendly ? <span className="toast-detail">{friendly}</span> : null}
        <Link
          to={
            result.operation_id
              ? '/logs?operation=' + result.operation_id
              : '/settings?section=audit'
          }
          className="toast-link"
        >
          {t('models.testErrorJournal')}
        </Link>
      </>,
      { tone: 'error', timeout: 10000 },
    );
  }

  function notifyTestFailure(err: unknown) {
    setFeedback((lang==='ru'?'Ошибка · ':'Error · ')+describeApiError(err,t).message);
    const described = describeApiError(err, t);
    notify(
      <>
        <span className="toast-line">{described.message}</span>
        <Link
          to={
            err instanceof ApiError && err.operation_id
              ? '/logs?operation=' + err.operation_id
              : '/settings?section=audit'
          }
          className="toast-link"
        >
          {t('models.testErrorJournal')}
        </Link>
      </>,
      { tone: 'error', timeout: 10000 },
    );
  }

  /** Refresh the provider catalog: new models land in the list disabled. */
  async function runRefreshModels() {
    if (!current || !current.is_enabled) return;
    setRefreshing(true);
    try {
      const result = await client.refreshProviderModels(current.id);
      await onSaved();
      if (result.ok) {
        const created = result.created ?? 0;
        setFeedback([t('models.refreshDone'),result.models_discovered!=null?found(result.models_discovered):'—',
          created>0?refreshAddedText(created,lang,t):t('models.refreshUpToDate')].join(' · '));
        notify(
          <>
            <span className="toast-line">{t('models.refreshDone')}</span>
            {result.models_discovered != null && <span>{found(result.models_discovered)}</span>}
            {created > 0 ? (
              <span className="toast-detail">{refreshAddedText(created, lang, t)}</span>
            ) : (
              <span className="toast-detail">{t('models.refreshUpToDate')}</span>
            )}
          </>,
          { tone: 'success', timeout: 4000 },
        );
      } else {
        setFeedback((lang==='ru'?'Каталог · ':'Catalog · ')+t('models.refreshFail')+' · '+(result.error_code??'—'));
        const detail = result.error_detail?.trim();
        notify(
          <>
            <span className="toast-line">
              {`${t('models.refreshFail')} · ${result.error_code ?? ''}`}
            </span>
            {detail ? <span className="toast-detail">{detail}</span> : null}
            <Link to="/settings?section=audit" className="toast-link">
              {t('models.testErrorJournal')}
            </Link>
          </>,
          { tone: 'error', timeout: 10000 },
        );
      }
    } catch (err) {
      notifyTestFailure(err);
    } finally {
      setRefreshing(false);
    }
  }

  async function deleteProvider() {
    if (!provider) return;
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
  // All models are shown by default; «Только активные» narrows the list.
  const catalog = providerConfigs.filter(
    (c) =>
      (!query || `${c.display_name} ${c.model_id}`.toLowerCase().includes(query)) &&
      (catalogFilter === 'all' || c.is_enabled),
  );
  const totalModels = provider
    ? provider.models_total ?? providerConfigs.length
    : providerConfigs.length;

  const pill = provider ? providerStatus(current ?? provider, tests) : null;

  return (
    <SettingsDrawer
      labelledBy="pm-provider-title"
      title={provider ? t('models.providerEditor') : t('models.newProvider')}
      subtitle={
        provider ? <span>{provider.name}</span> : null
      }
      statusPill={
        provider?.account_connected === false
          ? <StatusPill tone="wait" label={lang === 'ru' ? 'Требуется авторизация' : 'Sign in required'} />
          : pill && current ? <StatusPill tone={pill[0]} label={t(pill[1])} /> : null
      }
      leftActions={
        <>
          <Button
            onClick={() => void runTest()}
            disabled={locked || provider?.account_connected === false || testing || (provider ? !enabled : false) || !draftTestReady || (personal && dirty)}
            data-testid="pm-provider-test"
          >
            {testing ? t('models.testing') : t('models.test')}
          </Button>
          {provider && !personal ? (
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
      saveDisabled={locked || (isAccount && !personal) || (switching && (!needsKey || !apiKey.trim())) || (needsKey && !provider?.has_api_key && !apiKey.trim())}
      dirty={dirty && !locked}
      error={error}
      onClose={onClose}
    >
      {provider ? (
        <div
          className="pm-detail-tabs"
          role="tablist"
          aria-label={t('models.providerEditor')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'settings'}
            className={tab === 'settings' ? 'active' : ''}
            onClick={() => setTab('settings')}
            data-testid="pm-provider-tab-settings"
          >
            {t('models.tabSettings')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'models'}
            className={tab === 'models' ? 'active' : ''}
            disabled={locked}
            onClick={() => setTab('models')}
            data-testid="pm-provider-tab-models"
          >
            {t('models.tabModels').replace('{count}', String(totalModels))}
          </button>
        </div>
      ) : null}

      {feedback && <p className="notice" role="status" data-testid="provider-feedback">{feedback}</p>}
      <div className="pm-master-switch">
        <div>
          <b>{t('models.masterConnection')}</b>
        </div>
        <ActivitySwitch
          checked={enabled}
          pending={toggling || locked}
          ariaLabel={t('models.masterConnectionAria')}
          testId="pm-master-provider"
          onChange={(next) => void toggleEnabled(next)}
        />
      </div>

      <fieldset
        className="pm-settings-fields"
        hidden={tab !== 'settings'}
        disabled={provider ? !enabled && !personal : false}
      >
        {provider && !enabled ? (
          <p className="notice pm-block-note">{t('models.disabledNote')}</p>
        ) : null}

        <div className="pm-form-grid">
          <div className="pm-field">
            <label htmlFor="pm-provider-name">{t('models.providerName')}</label>
            <input
              id="pm-provider-name"
              disabled={locked}
              type="text"
              value={name}
              maxLength={200}
              placeholder={lang === 'ru' ? 'Название провайдера' : 'Provider name'}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="pm-field">
            <label htmlFor="pm-provider-kind">{t('models.kindLabel')}</label>
            <select
              id="pm-provider-kind"
              value={kind}
              disabled={locked || personal}
              onChange={(event) => {
                const next = event.target.value;
                setApiKey('');
                if (personal) setBaseUrl(next === 'openai_responses' ? 'https://api.openai.com/v1' : '');
                setKind(next);
                setAuthMethod(authMethodsForKind(next)[0] ?? 'api_key');
              }}
            >
              {KINDS.map((value) => (
                  <option key={value} value={value}>
                    {kindLabel(value, t)}
                  </option>
                ))}
            </select>
          </div>
        </div>

        <div className="pm-form-grid">
          <div className="pm-field">
            <label htmlFor="pm-provider-auth">{t('models.authLabel')}</label>
            {supportedMethods.length === 1 ? (
              <p className="pm-auth-single" id="pm-provider-auth" data-testid="pm-auth-single">
                {t(AUTH_LABEL[supportedMethods[0]])}
              </p>
            ) : (
              <select
                id="pm-provider-auth"
                disabled={locked}
                value={effectiveAuth}
                onChange={(event) => {
                  setApiKey('');
                  setAuthMethod(event.target.value as ModelAuthMethod);
                }}
              >
                {supportedMethods.map((method) => (
                  <option key={method} value={method}>
                    {t(AUTH_LABEL[method])}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="pm-field">
            <label htmlFor="pm-provider-timeout">{t('models.timeout')}</label>
            <input
              id="pm-provider-timeout"
              type="number"
              min={1}
              max={600}
              disabled={locked}
              value={timeoutSeconds}
              onChange={(event) => setTimeoutSeconds(event.target.value)}
            />
          </div>
        </div>

        {provider?.max_output_tokens != null && (
          <label>
            <input type="checkbox" checked={inheritLimit} onChange={event => setInheritLimit(event.target.checked)} />
            {lang === 'ru' ? 'Снять ограничение ответа провайдера' : 'Remove provider response limit'} ({provider.max_output_tokens})
          </label>
        )}
        {switching && personal && <p role="status">{lang === 'ru'
          ? 'После сохранения запросы будут оплачиваться через API. Локальный доступ через аккаунт будет удалён.'
          : 'Saving switches billing to the API and removes local account access.'}</p>}
        {isAccount ? (
          <ChatPlanFields
            enabled={enabled}
            accountId={provider?.id}
            name={name.trim()}
            timeout={timeoutValue}
            lock={setLocked}
            onSaved={onSaved}
            onConnected={async (id, ok) => {
              await onConnected(id);
              if (!ok) notify(<span>{lang === 'ru' ? 'Вход выполнен. Не удалось загрузить каталог моделей.' : 'Signed in. Model catalog unavailable.'}</span>);
            }}
          />
        ) : (
          <>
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
            {needsKey && (
              <div className="pm-field">
                <label htmlFor="pm-provider-key">{t('models.apiKey')}</label>
                <input
                  id="pm-provider-key"
                  type="password"
                  autoComplete="new-password"
                  placeholder={
                    provider?.has_api_key
                      ? t('models.apiKeyKeep')
                      : t('models.apiKeyInsert')
                  }
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
                <small>
                  {provider?.has_api_key && !apiKey.trim()
                    ? `${t('models.keySavedPrefix')} ${provider.masked_api_key ?? '—'}`
                    : null}
                </small>
                {baseUrlChangedWithKey && (
                  <small role="alert" className="pm-inline-error" data-testid="pm-reenter-key">
                    {t('models.reenterKey')}
                  </small>
                )}
              </div>
            )}
          </>
        )}

        {!provider && !isAccount ? (
          <p className="notice">{t('models.newProviderNote')}</p>
        ) : null}
      </fieldset>

      {provider && tab === 'models' ? (
        <div className="pm-connection-models">

          <div className="stack">
            <div className="pm-models-actions">
              <Button
                onClick={() => void runRefreshModels()}
                disabled={!enabled || refreshing || provider.account_connected === false}
                data-testid="pm-refresh-models"
              >
                {t('models.refreshListModels')}
              </Button>
              {!personal && (
                <Button
                  onClick={() => navigate(() => onOpenNewModel(provider.id))}
                  disabled={!enabled}
                  data-testid="pm-add-model-from-provider"
                >
                  {t('models.addModelFromProvider')}
                </Button>
              )}
            </div>
          </div>
          <div className="pm-toolbar">
            {totalModels > 10 && <input
              type="search"
              aria-label={t('models.search')}
              placeholder={t('models.searchModelAction')}
              value={catalogQuery}
              onChange={(event) => setCatalogQuery(event.target.value)}
            />}
            <label className="pm-check-row pm-only-active">
              <input
                type="checkbox"
                checked={catalogFilter === 'active'}
                onChange={(event) =>
                  setCatalogFilter(event.target.checked ? 'active' : 'all')
                }
                data-testid="pm-only-active"
              />
              <span>{t('models.onlyActive')}</span>
            </label>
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
                      <th>{lang === 'ru' ? 'Модель' : 'Model'}</th>
                      <th>{t('models.colActivity')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {catalog.map((config) => (
                      <tr key={config.id} data-testid={`provider-catalog-row-${config.id}`}>
                        <td>
                          <button
                            type="button"
                            className="pm-model-title"
                            title={`${config.display_name} · ${config.model_id}`}
                            onClick={() => navigate(() => onOpenConfig(config))}
                          >
                            {config.display_name}
                          {provider.account_connected === false && <small>{lang === 'ru' ? 'Требуется авторизация' : 'Sign in required'}</small>}
                          {config.catalog_present === false && <small>{lang === 'ru' ? 'Нет в последнем каталоге' : 'Missing from latest catalog'}</small>}
                          {config.display_name !== config.model_id && <small style={{display: 'block'}}>{config.model_id}</small>}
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
                          {t('models.catalogEmptySearch')}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              <p className="pm-catalog-note">
                {(query || catalogFilter === 'active' ? t('models.catalogNote') : t('models.catalogNote').split(' · ')[0])
                  .replace('{active}', String(provider.models_enabled ?? providerConfigs.filter((c) => c.is_enabled).length))
                  .replace('{total}', String(totalModels))
                  .replace('{shown}', String(catalog.length))}
              </p>
            </>
          )}

        </div>
      ) : null}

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
          provider ? `${provider.name}: ${t('models.deleteProviderText')}` : undefined
        }
        confirmLabel={t('models.confirmDelete')}
        cancelLabel={t('common.cancel')}
        danger
        pending={deleting}
      />
    </SettingsDrawer>
  );
}

function initialAuthMethod(provider: ModelProvider | null): ModelAuthMethod {
  if (!provider) return 'none';
  const methods = provider.auth_methods ?? authMethodsForKind(provider.kind);
  if (provider.kind === 'chatgpt_plan') return 'account';
  if (provider.has_api_key) return 'api_key';
  return methods[0] ?? 'none';
}

function kindLabel(
  value: string,
  t: (key: TranslationKey) => string,
): string {
  if (value === 'openai_responses') return 'OpenAI Responses';
  if (value === 'anthropic_messages') return 'Anthropic Messages';
  return t('models.kindOpenai');
}

