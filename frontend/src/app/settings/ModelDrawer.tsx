import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  Colleague,
  ModelConfig,
  ModelConfigCheckResult,
  ModelConfigCreateRequest,
  ModelProvider,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import { Button, ConfirmDialog, ErrorState } from '../../shared/ui';
import { ActivitySwitch } from './ActivitySwitch';
import { SettingsDrawer } from './SettingsDrawer';
import { modelStatus, StatusPill, type ProviderTestMap } from './pmStatus';

interface ModelDrawerProps {
  /** null → new model. */
  config: ModelConfig | null;
  /** Preselected provider for a new model. */
  presetProviderId: string | null;
  providers: ModelProvider[];
  /** Last saved check of this model on the page (one short generation). */
  testResult: ModelConfigCheckResult | null;
  /** null = the colleague list failed to load (honest state). */
  colleagues: Colleague[] | null;
  colleaguesError: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onConfigPatched: (config: ModelConfig) => void;
  onTestRecorded: (configId: string, result: ModelConfigCheckResult) => void;
}

type Section = 'settings' | 'caps' | 'prices' | 'colleagues' | 'test';

const SECTIONS: Section[] = ['settings', 'caps', 'prices', 'colleagues', 'test'];

/**
 * Model editor (prototype «Модель»). Provider and model_id are read-only for
 * an existing model — the API does not allow changing them. Costs are sent
 * per 1 000 tokens; an empty field means "unknown" and clears the value
 * on the server.
 */
export function ModelDrawer({
  config,
  presetProviderId,
  providers,
  testResult,
  colleagues,
  colleaguesError,
  onClose,
  onSaved,
  onConfigPatched,
  onTestRecorded,
}: ModelDrawerProps) {
  const { t } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [current, setCurrent] = useState<ModelConfig | null>(config);
  const [displayName, setDisplayName] = useState(config?.display_name ?? '');
  const [modelId, setModelId] = useState(config?.model_id ?? '');
  const [providerId, setProviderId] = useState(
    config?.provider_id ?? presetProviderId ?? '',
  );
  const [contextWindow, setContextWindow] = useState(
    String(config?.context_window ?? 8192),
  );
  const [isDefault, setIsDefault] = useState(config?.is_default ?? false);
  const [costIn, setCostIn] = useState(config?.cost_input_per_1k ?? '');
  const [costOut, setCostOut] = useState(config?.cost_output_per_1k ?? '');
  const [currency, setCurrency] = useState(config?.currency ?? 'USD');
  const [newEnabled, setNewEnabled] = useState(true);
  const [section, setSection] = useState<Section>('settings');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const serverConfig = config ? current ?? config : null;
  const enabled = serverConfig ? serverConfig.is_enabled : newEnabled;
  const provider =
    providers.find(
      (p) => p.id === (serverConfig ? serverConfig.provider_id : providerId),
    ) ?? null;
  const providerEnabled = provider?.is_enabled ?? false;
  const blocked = !enabled || !providerEnabled;
  const canTest = !!serverConfig && enabled && providerEnabled;

  const dirty = config
    ? displayName !== config.display_name ||
      contextWindow !== String(config.context_window) ||
      isDefault !== config.is_default ||
      costIn !== (config.cost_input_per_1k ?? '') ||
      costOut !== (config.cost_output_per_1k ?? '') ||
      currency !== config.currency
    : displayName !== '' ||
      modelId !== '' ||
      contextWindow !== '8192' ||
      isDefault ||
      costIn !== '' ||
      costOut !== '' ||
      currency !== 'USD' ||
      !newEnabled;

  function validate(): string | null {
    if (!displayName.trim()) {
      return t('models.errModelName');
    }
    if (!config && !modelId.trim()) {
      return t('models.errModelId');
    }
    const context = Number(contextWindow);
    if (!Number.isInteger(context) || context < 1 || context > 2000000) {
      return t('models.errContext');
    }
    for (const value of [costIn, costOut]) {
      if (value.trim() !== '' && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
        return t('models.errCost');
      }
    }
    return null;
  }

  async function toggleEnabled(next: boolean) {
    if (!serverConfig) {
      setNewEnabled(next);
      return;
    }
    setToggling(true);
    setError(null);
    try {
      const updated = await client.patchModelConfig(serverConfig.id, {
        is_enabled: next,
      });
      setCurrent(updated);
      onConfigPatched(updated);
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
      if (serverConfig) {
        const original = config!;
        const patch: Record<string, unknown> = {};
        if (displayName.trim() !== original.display_name) {
          patch.display_name = displayName.trim();
        }
        if (Number(contextWindow) !== original.context_window) {
          patch.context_window = Number(contextWindow);
        }
        if (isDefault !== original.is_default) {
          patch.is_default = isDefault;
        }
        const nextCostIn = costIn.trim() === '' ? null : Number(costIn);
        const currentCostIn =
          original.cost_input_per_1k === null ? null : Number(original.cost_input_per_1k);
        if (nextCostIn !== currentCostIn) {
          patch.cost_input_per_1k = nextCostIn;
        }
        const nextCostOut = costOut.trim() === '' ? null : Number(costOut);
        const currentCostOut =
          original.cost_output_per_1k === null ? null : Number(original.cost_output_per_1k);
        if (nextCostOut !== currentCostOut) {
          patch.cost_output_per_1k = nextCostOut;
        }
        if (currency !== original.currency) {
          patch.currency = currency;
        }
        if (Object.keys(patch).length > 0) {
          await client.patchModelConfig(original.id, patch);
        }
        await onSaved();
        onClose();
      } else {
        const body: ModelConfigCreateRequest = {
          provider_id: providerId,
          model_id: modelId.trim(),
          display_name: displayName.trim(),
          context_window: Number(contextWindow),
          is_default: isDefault,
          currency,
        };
        if (costIn.trim() !== '') {
          body.cost_input_per_1k = Number(costIn);
        }
        if (costOut.trim() !== '') {
          body.cost_output_per_1k = Number(costOut);
        }
        const created = await client.createModelConfig(body);
        await onSaved();
        if (!newEnabled) {
          await client.patchModelConfig(created.id, { is_enabled: false });
          await onSaved();
        }
        onClose();
      }
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    if (!serverConfig) {
      return;
    }
    setTesting(true);
    try {
      // A saved model check is a real generation: /model-configs/{id}/check.
      const result = await client.checkModelConfig(serverConfig.id);
      onTestRecorded(serverConfig.id, result);
    } catch (err) {
      onTestRecorded(serverConfig.id, {
        ok: false,
        checked_at: new Date().toISOString(),
        error_code: describeApiError(err, t).code,
      });
    } finally {
      setTesting(false);
    }
  }

  async function deleteConfig() {
    if (!serverConfig) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await client.deleteModelConfig(serverConfig.id);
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

  const providerName = provider?.name ?? '—';
  const users = colleagues
    ? colleagues.filter((c) => c.revision?.model_config_id === serverConfig?.id)
    : [];
  const modelCheck: ProviderTestMap = serverConfig && testResult
    ? {
        [serverConfig.id]: {
          ok: testResult.ok,
          latency_ms: testResult.duration_ms ?? 0,
          error_code: testResult.error_code,
        },
      }
    : {};
  const pill = serverConfig
    ? modelStatus(serverConfig, providerEnabled, modelCheck)
    : null;
  const caps = Object.entries(serverConfig?.capabilities ?? {});

  const tabLabels: Record<Section, string> = {
    settings: t('models.tabSettings'),
    caps: t('models.capabilities'),
    prices: t('models.tabPrices'),
    colleagues: users.length
      ? `${t('models.tabColleagues')} (${users.length})`
      : t('models.tabColleagues'),
    test: t('models.tabTest'),
  };

  return (
    <SettingsDrawer
      labelledBy="pm-model-title"
      title={
        serverConfig
          ? serverConfig.display_name || t('models.modelIdMissing')
          : t('models.newConfig')
      }
      subtitle={
        <>
          <span className="pm-endpoint">
            {serverConfig ? serverConfig.model_id : t('models.modelIdMissing')}
          </span>
          <span>
            {providerName}
            {serverConfig ? '' : ` · ${t('models.modelNewSubtitle')}`}
          </span>
        </>
      }
      statusPill={
        pill && serverConfig ? (
          <StatusPill tone={pill[0]} label={t(pill[1])} />
        ) : null
      }
      leftActions={
        <>
          <Button
            onClick={() => void runTest()}
            disabled={!canTest || testing}
            title={canTest ? undefined : t('models.testUnavailable')}
            data-testid="pm-model-test"
          >
            {testing ? t('models.testing') : t('models.runTest')}
          </Button>
          {serverConfig ? (
            <Button
              variant="danger"
              onClick={() => setConfirmDelete(true)}
              data-testid="pm-model-delete"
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
          <b>{t('models.masterModel')}</b>
          <small>{t('models.masterModelHelp')}</small>
        </div>
        <ActivitySwitch
          checked={enabled}
          pending={toggling}
          disabled={!providerEnabled}
          ariaLabel={t('models.masterModelAria')}
          testId="pm-master-model"
          onChange={(next) => void toggleEnabled(next)}
        />
      </div>

      {blocked ? (
        <p className="notice pm-block-note">{t('models.blockedNote')}</p>
      ) : null}

      <div
        className="pm-detail-tabs"
        role="tablist"
        aria-label={t('models.modelTabs')}
      >
        {SECTIONS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={section === key}
            className={section === key ? 'active' : ''}
            onClick={() => setSection(key)}
            data-testid={`pm-model-tab-${key}`}
          >
            {tabLabels[key]}
          </button>
        ))}
      </div>

      <fieldset className="pm-settings-fields" disabled={blocked}>
        {section === 'settings' ? (
          <div className="stack">
            <div className="pm-field">
              <label htmlFor="pm-model-name">{t('models.displayName')}</label>
              <input
                id="pm-model-name"
                type="text"
                value={displayName}
                maxLength={200}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </div>
            <div className="pm-field">
              <label htmlFor="pm-model-provider">{t('models.provider')}</label>
              {serverConfig ? (
                <>
                  <select id="pm-model-provider" disabled value={serverConfig.provider_id}>
                    <option value={serverConfig.provider_id}>{providerName}</option>
                  </select>
                  <small>{t('models.providerReadOnly')}</small>
                </>
              ) : (
                <select
                  id="pm-model-provider"
                  value={providerId}
                  onChange={(event) => setProviderId(event.target.value)}
                >
                  {providers
                    .filter((p) => p.is_enabled)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              )}
            </div>
            <div className="pm-field">
              <label htmlFor="pm-model-id">{t('models.modelId')}</label>
              <input
                id="pm-model-id"
                type="text"
                value={modelId}
                maxLength={255}
                disabled={!!serverConfig}
                onChange={(event) => setModelId(event.target.value)}
              />
              {serverConfig ? <small>{t('models.modelIdReadOnly')}</small> : null}
            </div>
            <div className="pm-field">
              <label htmlFor="pm-model-context">{t('models.context')}</label>
              <input
                id="pm-model-context"
                type="number"
                min={1}
                max={2000000}
                value={contextWindow}
                onChange={(event) => setContextWindow(event.target.value)}
              />
            </div>
            <div className="pm-field pm-check-row">
              <label htmlFor="pm-model-default">
                <input
                  id="pm-model-default"
                  type="checkbox"
                  checked={isDefault}
                  onChange={(event) => setIsDefault(event.target.checked)}
                />
                <span>{t('models.isDefault')}</span>
              </label>
            </div>
          </div>
        ) : null}

        {section === 'caps' ? (
          <div className="stack">
            {caps.length === 0 ? (
              <p className="muted">{t('models.capabilitiesMissing')}</p>
            ) : (
              <ul className="pm-caps-list">
                {caps.map(([key, value]) => (
                  <li key={key}>
                    <span className="pm-key">{key}</span>
                    <span className="pm-value">{String(value)} · {t('models.unverified')}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint" role="status">
              {t('models.capsNote')}
            </p>
          </div>
        ) : null}

        {section === 'prices' ? (
          <div className="stack">
            <div className="pm-form-grid">
              <div className="pm-field">
                <label htmlFor="pm-model-currency">{t('models.currency')}</label>
                <select
                  id="pm-model-currency"
                  value={currency}
                  onChange={(event) => setCurrency(event.target.value)}
                >
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                  {currency !== 'USD' && currency !== 'EUR' ? (
                    <option value={currency}>{currency}</option>
                  ) : null}
                </select>
              </div>
            </div>
            <div className="pm-form-grid">
              <div className="pm-field">
                <label htmlFor="pm-model-cost-in">{t('models.costIn')}</label>
                <input
                  id="pm-model-cost-in"
                  type="number"
                  min={0}
                  step="0.000001"
                  value={costIn}
                  placeholder="—"
                  onChange={(event) => setCostIn(event.target.value)}
                />
              </div>
              <div className="pm-field">
                <label htmlFor="pm-model-cost-out">{t('models.costOut')}</label>
                <input
                  id="pm-model-cost-out"
                  type="number"
                  min={0}
                  step="0.000001"
                  value={costOut}
                  placeholder="—"
                  onChange={(event) => setCostOut(event.target.value)}
                />
              </div>
            </div>
            <p className="hint" role="status">
              {t('models.costNote')}
            </p>
          </div>
        ) : null}

        {section === 'colleagues' ? (
          <div className="stack">
            {colleagues === null ? (
              <ErrorState
                description={colleaguesError ?? t('models.colleaguesUnavailable')}
              />
            ) : users.length === 0 ? (
              <p className="muted">{t('models.colleaguesEmpty')}</p>
            ) : (
              <ul className="pm-caps-list">
                {users.map((colleague) => (
                  <li key={colleague.id}>
                    <span className="pm-value">
                      <Link className="link" to={`/colleagues/${colleague.id}`}>
                        {colleague.name}{' '}
                        <span className="muted">@{colleague.handle}</span>
                      </Link>
                    </span>
                    <span className="pm-key">
                      {colleague.role === 'system_secretary'
                        ? t('colleagues.role.system_secretary')
                        : t('models.roleAi')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint" role="status">
              {t('models.colleaguesNote')}
            </p>
          </div>
        ) : null}

        {section === 'test' ? (
          <div className="stack">
            {!canTest ? (
              <p className="muted">{t('models.testUnavailable')}</p>
            ) : null}
            {testResult ? (
              <p className="notice" role="status" data-testid="pm-model-test-result">
                {testResult.ok
                  ? `${t('models.testPassed')}${testResult.duration_ms !== undefined ? ` · ${testResult.duration_ms} ms` : ''}`
                  : `${t('models.testNotPassed')} · ${testResult.error_code ?? ''}`}
              </p>
            ) : null}
            <p className="hint" role="status">
              {t('models.testNote')}
            </p>
          </div>
        ) : null}
      </fieldset>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => void deleteConfig()}
        title={t('models.deleteConfigTitle')}
        description={
          serverConfig
            ? `${serverConfig.display_name}: ${t('models.deleteConfigText')}`
            : undefined
        }
        confirmLabel={t('models.confirmDelete')}
        cancelLabel={t('common.cancel')}
        danger
        pending={deleting}
      />
    </SettingsDrawer>
  );
}
