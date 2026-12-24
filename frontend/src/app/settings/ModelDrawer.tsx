import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type {
  Colleague,
  ModelConfig,
  ModelConfigCheckResult,
  ModelConfigCreateRequest,
  ModelConfigPatchRequest,
  ModelProvider,
} from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n, type Language, type TranslationKey } from '../../i18n';
import { Avatar, Button, ConfirmDialog, ErrorState } from '../../shared/ui';
import { ActivitySwitch } from './ActivitySwitch';
import { SettingsDrawer } from './SettingsDrawer';
import { checkReasonText } from './checkReasons';
import {
  fromPer1k,
  isZeroPrice,
  maxFractionDigits,
  per1kToNumber,
  samePrice,
  toPer1k,
  type PriceUnit,
} from './costMath';
import {
  CONTEXT_MAX,
  CONTEXT_MIN,
  CONTEXT_STOPS,
  MAX_OUTPUT_MAX,
  MAX_OUTPUT_MIN,
  previewLimits,
} from './modelLimits';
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

type Section = 'settings' | 'caps' | 'prices' | 'colleagues';

const SECTIONS: Section[] = ['settings', 'caps', 'prices', 'colleagues'];

/**
 * Возможности модели (фиксированный список из §7 ТЗ). Статус строгий:
 * `capabilities.verified?.[key] === true` — «Поддерживается» (подтверждение
 * есть), `capabilities[key] === true` — «Заявлено, но не проверено»,
 * `false` — «Не поддерживается», ключа нет — «Нет данных». Ответ на обычный
 * запрос отдельные возможности не подтверждает: `verified` заполняет только
 * проба возможностей, которой в серверном API пока нет.
 */
const CAPABILITY_KEYS: { key: string; label: TranslationKey }[] = [
  { key: 'text', label: 'models.cap.text' },
  { key: 'images', label: 'models.cap.images' },
  { key: 'tools', label: 'models.cap.tools' },
  { key: 'json', label: 'models.cap.json' },
  { key: 'streaming', label: 'models.cap.streaming' },
  { key: 'reasoning', label: 'models.cap.reasoning' },
];

type CapStatus = 'supported' | 'unsupported' | 'declared' | 'unknown';

function verifiedMap(capabilities: Record<string, unknown>): Record<string, unknown> {
  const verified = capabilities.verified;
  return verified && typeof verified === 'object' && !Array.isArray(verified)
    ? (verified as Record<string, unknown>)
    : {};
}

function capabilityStatus(capabilities: Record<string, unknown>, key: string): CapStatus {
  const verified = verifiedMap(capabilities);
  if (verified[key] === true) {
    return 'supported';
  }
  const declared = capabilities[key];
  if (declared === true) {
    return 'declared';
  }
  if (declared === false) {
    return 'unsupported';
  }
  return 'unknown';
}

const CAP_STATUS_KEY: Record<CapStatus, TranslationKey> = {
  supported: 'models.cap.supported',
  unsupported: 'models.cap.unsupported',
  declared: 'models.cap.declared',
  unknown: 'models.cap.unknown',
};

function formatDuration(ms: number | undefined, lang: Language): string {
  if (ms === undefined || ms === null) {
    return '';
  }
  if (ms < 1000) {
    return lang === 'ru' ? `${ms} мс` : `${ms} ms`;
  }
  const seconds = (ms / 1000).toLocaleString(lang, { maximumFractionDigits: 2 });
  return lang === 'ru' ? `${seconds} с` : `${seconds} s`;
}

function formatNumber(value: number, lang: Language): string {
  return value.toLocaleString(lang);
}

/** Цена в API-строке: null — «неизвестно», ноль — явно бесплатно. */
function priceText(per1k: string | null, currency: string, lang: Language): string {
  if (per1k === null) {
    return '—';
  }
  const value = Number(per1k);
  const formatted = value.toLocaleString(lang, { maximumFractionDigits: 6 });
  return `${formatted} ${currency}`;
}

/**
 * Model editor (prototype «Модель»). Provider and model_id are read-only for
 * an existing model — the API does not allow changing them. Costs are stored
 * per 1 000 tokens; the field can be shown per 1 000 or per 1 000 000 with an
 * exact lossless conversion. An empty field means "unknown" (null), an
 * explicit free model sends 0.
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
  const { t, lang } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [current, setCurrent] = useState<ModelConfig | null>(config);
  const [displayName, setDisplayName] = useState(config?.display_name ?? '');
  const [modelId, setModelId] = useState(config?.model_id ?? '');
  const [providerId, setProviderId] = useState(
    config?.provider_id ?? presetProviderId ?? providers.find(p => p.is_enabled && p.kind !== 'chatgpt_plan')?.id ?? '',
  );
  const [contextWindow, setContextWindow] = useState(
    String(config?.context_window ?? 8192),
  );
  const [declaredWindow, setDeclaredWindow] = useState(
    config?.context_window_declared != null ? String(config.context_window_declared) : '',
  );
  const [maxOutput, setMaxOutput] = useState(
    config?.max_output_tokens != null ? String(config.max_output_tokens) : '',
  );
  const [isDefault, setIsDefault] = useState(config?.is_default ?? false);

  // Тарифы: бесплатная модель, валюта, отдельные цены входа/выхода и единица.
  const [freeModel, setFreeModel] = useState(
    isZeroPrice(config?.cost_input_per_1k ?? null) &&
      isZeroPrice(config?.cost_output_per_1k ?? null),
  );
  const [currency, setCurrency] = useState(config?.currency ?? 'USD');
  const [priceUnit, setPriceUnit] = useState<PriceUnit>('1k');
  /** Сырой текст, введённый в текущей единице: пересчёт идёт от него. */
  const [rawIn, setRawIn] = useState(
    config?.cost_input_per_1k != null ? fromPer1k(config.cost_input_per_1k, '1k') : '',
  );
  const [rawOut, setRawOut] = useState(
    config?.cost_output_per_1k != null ? fromPer1k(config.cost_output_per_1k, '1k') : '',
  );

  const [newEnabled, setNewEnabled] = useState(true);
  const [section, setSection] = useState<Section>('settings');
  const [testingOpen, setTestingOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [confirmTest, setConfirmTest] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);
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

  /** Подписочная модель (провайдер chatgpt_plan): цена не редактируется. */
  const subscriptionModel = provider?.kind === 'chatgpt_plan';

  const users = colleagues
    ? colleagues.filter((c) => c.revision?.model_config_id === serverConfig?.id)
    : [];
  const revisionMaxTokens = useMemo(() => {
    const tokens = users
      .map((c) => c.revision?.max_tokens)
      .filter((v): v is number => typeof v === 'number');
    return tokens.length ? Math.min(...tokens) : null;
  }, [users]);

  const savedCostIn = config?.cost_input_per_1k ?? null;
  const savedCostOut = config?.cost_output_per_1k ?? null;

  const parsedIn = freeModel ? '0' : toPer1k(rawIn, priceUnit);
  const parsedOut = freeModel ? '0' : toPer1k(rawOut, priceUnit);
  const costInInvalid = !freeModel && rawIn.trim() !== '' && parsedIn === null;
  const costOutInvalid = !freeModel && rawOut.trim() !== '' && parsedOut === null;
  // Отображаемый текст: при верном вводе — точная форма в выбранной единице,
  // при вводе с лишними знаками — то, что ввёл пользователь (для правки).
  const costInText =
    costInInvalid || rawIn.trim() === '' || parsedIn === null
      ? rawIn
      : fromPer1k(parsedIn, priceUnit);
  const costOutText =
    costOutInvalid || rawOut.trim() === '' || parsedOut === null
      ? rawOut
      : fromPer1k(parsedOut, priceUnit);

  const declaredValue = declaredWindow.trim() === '' ? null : Number(declaredWindow);
  const declaredValid =
    declaredValue === null ||
    (Number.isInteger(declaredValue) &&
      declaredValue >= CONTEXT_MIN &&
      declaredValue <= CONTEXT_MAX);
  const chosenValue = Number(contextWindow);
  const contextValid =
    Number.isInteger(chosenValue) &&
    chosenValue >= CONTEXT_MIN &&
    chosenValue <= CONTEXT_MAX;
  const ceiling = Math.min(declaredValid && declaredValue ? declaredValue : Infinity, config?.runtime_context ?? Infinity);
  const contextExceedsDeclared = contextValid && chosenValue > ceiling;
  const maxOutputValid =
    maxOutput.trim() === '' ||
    (Number.isInteger(Number(maxOutput)) &&
      Number(maxOutput) >= MAX_OUTPUT_MIN &&
      Number(maxOutput) <= MAX_OUTPUT_MAX);

  const dirty = config
    ? displayName !== config.display_name ||
      contextWindow !== String(config.context_window) ||
      declaredWindow !==
        (config.context_window_declared != null
          ? String(config.context_window_declared)
          : '') ||
      maxOutput !==
        (config.max_output_tokens != null ? String(config.max_output_tokens) : '') ||
      isDefault !== config.is_default ||
      !samePrice(parsedIn, savedCostIn) ||
      !samePrice(parsedOut, savedCostOut) ||
      currency !== config.currency
    : displayName !== '' ||
      modelId !== '' ||
      contextWindow !== '8192' ||
      declaredWindow !== '' ||
      maxOutput !== '' ||
      isDefault ||
      !samePrice(parsedIn, null) ||
      !samePrice(parsedOut, null) ||
      currency !== 'USD' ||
      !newEnabled;

  /**
   * Действующие ограничения: серверный `limits` для сохранённой версии без
   * правок; при несохранённых правках — повторённая серверная формула, чтобы
   * блок честно отражал то, что будет после сохранения.
   */
  const limits = useMemo(() => {
    const base = serverConfig?.limits;
    if (base && !dirty) {
      return base;
    }
    return previewLimits({
      declared: declaredValid ? declaredValue : base?.declared ?? null,
      chosen: contextValid ? chosenValue : base?.chosen ?? 8192,
      maxOutput: maxOutput.trim() === '' || !maxOutputValid ? null : Number(maxOutput),
      providerMaxOutput: provider?.max_output_tokens ?? base?.max_output.provider ?? null,
      runtime: config?.runtime_context,
      reportedOutput: config?.reported_output,
      colleagueMaxTokens: revisionMaxTokens,
      reserve: base?.reserve_floor,
    });
  }, [
    serverConfig,
    config,
    dirty,
    declaredValid,
    declaredValue,
    contextValid,
    chosenValue,
    maxOutput,
    maxOutputValid,
    provider,
    revisionMaxTokens,
  ]);

  const answer = limits.max_output;
  const outputSources = [
    [answer.provider, t('models.limitMaxOutputProvider')],
    [answer.model, t('models.limitMaxOutputModel')],
    [answer.colleague, t('models.limitMaxOutputColleague')],
    [config?.reported_output, lang === 'ru' ? 'Предел из каталога' : 'Catalog output limit'],
    [limits.effective_context, t('models.limitEffectiveContext')],
  ].filter(([value]) => value === answer.effective).map(([, label]) => label);
  const outputSource = outputSources.join(', ') || (lang === 'ru'
    ? 'Расчётное значение до уточнения предела' : 'Estimated until an output limit is available');

  function validate(): string | null {
    if (!displayName.trim()) {
      return t('models.errModelName');
    }
    if (!config && !modelId.trim()) {
      return t('models.errModelId');
    }
    if (!contextValid) {
      return t('models.errContext');
    }
    if (!declaredValid) {
      return t('models.errDeclared');
    }
    if (contextExceedsDeclared) {
      return t('models.errContextExceedsDeclared').replace(
        '{declared}',
        formatNumber(ceiling, lang),
      );
    }
    if (!maxOutputValid) {
      return t('models.errMaxOutput');
    }
    if (costInInvalid || costOutInvalid) {
      return t('models.errCostPrecision').replace(
        '{digits}',
        String(maxFractionDigits(priceUnit)),
      );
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
      const nextIn = parsedIn;
      const nextOut = parsedOut;
      const declared = declaredWindow.trim() === '' ? null : Number(declaredWindow);
      const maxTokens = maxOutput.trim() === '' ? null : Number(maxOutput);
      if (serverConfig) {
        const original = config!;
        const patch: ModelConfigPatchRequest = {};
        if (displayName.trim() !== original.display_name) {
          patch.display_name = displayName.trim();
        }
        if (Number(contextWindow) !== original.context_window) {
          patch.context_window = Number(contextWindow);
        }
        if (declared !== (original.context_window_declared ?? null)) {
          patch.context_window_declared = declared;
        }
        if (maxTokens !== (original.max_output_tokens ?? null)) {
          patch.max_output_tokens = maxTokens;
        }
        if (isDefault !== original.is_default) {
          patch.is_default = isDefault;
        }
        if (!subscriptionModel) {
          if (!samePrice(nextIn, original.cost_input_per_1k)) {
            patch.cost_input_per_1k = nextIn === null ? null : per1kToNumber(nextIn);
          }
          if (!samePrice(nextOut, original.cost_output_per_1k)) {
            patch.cost_output_per_1k = nextOut === null ? null : per1kToNumber(nextOut);
          }
          if (currency !== original.currency) {
            patch.currency = currency;
          }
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
          context_window_declared: declared,
          max_output_tokens: maxTokens,
          is_default: isDefault,
          currency,
        };
        if (!subscriptionModel) {
          if (nextIn !== null) {
            body.cost_input_per_1k = per1kToNumber(nextIn);
          }
          if (nextOut !== null) {
            body.cost_output_per_1k = per1kToNumber(nextOut);
          }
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

  /** Проверка сохранённой конфигурации: одна короткая генерация, без ретраев. */
  async function runTest() {
    if (!serverConfig) {
      return;
    }
    setConfirmTest(false);
    // Результат раскрывается в блоке «Настройки» из любой вкладки карточки;
    // переключение вкладки не сбрасывает несохранённые правки формы.
    setSection('settings');
    setTestingOpen(true);
    setTesting(true);
    try {
      // A saved model check is a real generation: /model-configs/{id}/check.
      const result = await client.checkModelConfig(serverConfig.id);
      onTestRecorded(serverConfig.id, result);
    } catch (err) {
      const described = describeApiError(err, t);
      onTestRecorded(serverConfig.id, {
        ok: false,
        config_id: serverConfig.id,
        checked_at: new Date().toISOString(),
        error_code: described.code,
        error_detail: described.message,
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

  function setPriceUnitSynced(next: PriceUnit) {
    if (next === priceUnit) {
      return;
    }
    // Пересчёт от сырого текста: точность не теряется при 1k ↔ 1M.
    const convertedIn = rawIn.trim() === '' ? null : toPer1k(rawIn, priceUnit);
    const convertedOut = rawOut.trim() === '' ? null : toPer1k(rawOut, priceUnit);
    setPriceUnit(next);
    if (convertedIn !== null) {
      setRawIn(fromPer1k(convertedIn, next));
    }
    if (convertedOut !== null) {
      setRawOut(fromPer1k(convertedOut, next));
    }
  }

  function toggleFree(next: boolean) {
    setFreeModel(next);
    if (next) {
      setRawIn('0');
      setRawOut('0');
    } else {
      // Из «бесплатной» в «неизвестно»: пустые поля = неизвестно, не ноль.
      setRawIn('');
      setRawOut('');
    }
  }

  const providerName = provider?.name ?? '—';
  const modelCheck: ProviderTestMap =
    serverConfig && testResult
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

  const tabLabels: Record<Section, string> = {
    settings: t('models.tabSettings'),
    caps: t('models.capabilities'),
    prices: t('models.tabPrices'),
    colleagues: users.length
      ? `${t('models.tabColleagues')} (${users.length})`
      : t('models.tabColleagues'),
  };

  const capped = Number.isFinite(ceiling);
  const stops = CONTEXT_STOPS.filter(value => value < ceiling);
  if (capped) stops.push(ceiling);
  const sliderLimit = stops.length - 1;
  const sliderIndex = Math.max(0, stops.filter(value => value <= chosenValue).length - 1);
  const stopIndexes = stops.map((_, index) => index);

  function onSlider(index: number) {
    const value = stops[index];
    setContextWindow(String(value));
  }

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
          {serverConfig && <span className="pm-endpoint">{serverConfig.model_id}</span>}
          <span>{providerName}</span>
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
            onClick={() => setConfirmTest(true)}
            disabled={!canTest || testing}
            title={canTest ? t('models.testWarnShort') : t('models.testUnavailable')}
            data-testid="pm-model-test"
          >
            {testing ? t('models.testingModel') : t('models.runTest')}
          </Button>
          {serverConfig && !subscriptionModel ? (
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
      saveDisabled={contextExceedsDeclared || !contextValid || !declaredValid || !maxOutputValid}
      dirty={dirty}
      error={error}
      onClose={onClose}
    >
      <div className="pm-master-switch">
        <div>
          <b>{t('models.masterModel')}</b>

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
            <div className="pm-form-grid">
            <div className="pm-field">
              <label htmlFor="pm-model-name">{t('models.displayName')}</label>
              <input
                placeholder="Qwen 4"
                readOnly={subscriptionModel}
                id="pm-model-name"
                type="text"
                value={displayName}
                maxLength={200}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </div>

              {!presetProviderId && <div className="pm-field">
                <label htmlFor="pm-model-provider">{t('models.provider')}</label>
                {serverConfig ? (
                  <>
                    <input
                      id="pm-model-provider"
                      type="text"
                      readOnly
                      value={providerName}
                      data-testid="pm-model-provider-readonly"
                    />

                  </>
                ) : (
                  <select
                    id="pm-model-provider"
                    value={providerId}
                    onChange={(event) => setProviderId(event.target.value)}
                  >
                    {providers
                      .filter((p) => p.is_enabled && p.kind !== 'chatgpt_plan')
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                )}
              </div>}
              <div className="pm-field">
                <label htmlFor="pm-model-id">{t('models.modelId')}</label>
                <input
                  placeholder="qwen4-35b-a3b"
                  id="pm-model-id"
                  type="text"
                  value={modelId}
                  maxLength={255}
                  readOnly={!!serverConfig}
                  onChange={(event) => setModelId(event.target.value)}
                  data-testid="pm-model-id"
                />
              </div>
            </div>

            <div className="pm-field pm-check-row">
              <label htmlFor="pm-model-default">
                <input
                  disabled={subscriptionModel}
                  id="pm-model-default"
                  type="checkbox"
                  checked={isDefault}
                  onChange={(event) => setIsDefault(event.target.checked)}
                />
                <span>{t('models.isDefault')}</span>
              </label>
            </div>
            <p className="hint" role="note" data-testid="pm-model-default-hint">
              {t('models.isDefaultHelp')}
            </p>

            <div className="pm-form-grid">
            <div className="pm-field">
              <label htmlFor="pm-model-declared">
                {t('models.declaredContext')}
              </label>
              <input
                id="pm-model-declared"
                type="number"
                min={CONTEXT_MIN}
                max={CONTEXT_MAX}
                step={1}
                value={declaredWindow}
                placeholder={t('models.declaredUnknown')}
                onChange={(event) => {
                  const value = event.target.value;
                  if (!config && (contextWindow === (declaredWindow || '8192'))) setContextWindow(value || '8192');
                  setDeclaredWindow(value);
                }}
                data-testid="pm-model-declared"
                aria-invalid={!declaredValid}
              />
            </div>
            <div className="pm-field">
              <label htmlFor="pm-model-max-output">{t('models.maxOutput')}</label>
              <input
                id="pm-model-max-output"
                type="number"
                min={MAX_OUTPUT_MIN}
                max={MAX_OUTPUT_MAX}
                step={1}
                value={maxOutput}
                placeholder={t('models.maxOutputPlaceholder')}
                onChange={(event) => setMaxOutput(event.target.value)}
                data-testid="pm-model-max-output"
                aria-invalid={!maxOutputValid}
              />

            </div>

            </div>
            {!declaredValid ? (
              <p className="notice pm-inline-error" role="alert">
                {t('models.errDeclared')}
              </p>
            ) : null}

            <div className="pm-field">
              <label htmlFor="pm-model-context-field">{t('models.context')}</label>
              <input
                id="pm-model-context-field"
                type="number"
                min={CONTEXT_MIN}
                max={capped ? ceiling : CONTEXT_MAX}
                step={1}
                value={contextWindow}
                onChange={(event) => setContextWindow(event.target.value)}
                data-testid="pm-model-context"
                aria-invalid={contextExceedsDeclared || !contextValid}
              />
              <input
                type="range"
                className="pm-context-slider"
                aria-label={t('models.contextSlider')}
                min={0}
                max={sliderLimit}
                step={1}
                value={sliderIndex > sliderLimit ? sliderLimit : sliderIndex}
                onChange={(event) => onSlider(Number(event.target.value))}
                data-testid="pm-model-context-slider"
              />
              <div className="pm-slider-ticks" aria-hidden="true">
                {stopIndexes.map((index) => (
                  <span key={stops[index]} className="pm-slider-tick">
                    {capped && index === sliderLimit ? (lang === 'ru' ? 'Макс.' : 'Max') : stops[index] >= 1048576
                      ? `${stops[index] / 1048576}${lang === 'ru' ? 'М' : 'M'}`
                      : `${stops[index] / 1024}${lang === 'ru' ? 'К' : 'K'}`}
                  </span>
                ))}
              </div>
              <small data-testid="pm-model-context-chosen">
                {t('models.contextChosen').replace(
                  '{n}',
                  formatNumber(Number.isFinite(chosenValue) ? chosenValue : 0, lang),
                )}
              </small>
            </div>
            {contextExceedsDeclared ? (
              <p
                className="notice pm-inline-error"
                role="alert"
                data-testid="pm-model-context-exceeds"
              >
                {t('models.errContextExceedsDeclared').replace(
                  '{declared}',
                  formatNumber(ceiling, lang),
                )}
              </p>
            ) : null}
            <div className="pm-limits" data-testid="pm-model-limits">
              <dl className="pm-limits-grid">
                <dt>{t('models.limitEffectiveContext')}</dt>
                <dd>{formatNumber(limits.effective_context, lang)}</dd>
                <dt>{t('models.limitMaxOutputEffective')}</dt>
                <dd>{formatNumber(limits.max_output.effective, lang)}</dd>
              </dl>
              <small>{outputSource}</small>
              <details><summary>{lang === 'ru' ? 'Подробная информация' : 'Details'}</summary>
              <dl className="pm-limits-grid">
                {config?.runtime_context && <><dt>{lang === 'ru' ? 'Предел подключения' : 'Runtime context'}</dt><dd>{formatNumber(config.runtime_context, lang)}</dd></>}
                {config?.reported_output && <><dt>{lang === 'ru' ? 'Предел ответа по каталогу' : 'Catalog output limit'}</dt><dd>{formatNumber(config.reported_output, lang)}</dd></>}
                <dt>{t('models.limitDeclared')}</dt>
                <dd data-testid="limit-declared">
                  {limits.declared === null
                    ? t('models.limitUnknown')
                    : formatNumber(limits.declared, lang)}
                  {limits.declared !== null && <small>{(config?.manual_context || declaredValue !== config?.context_window_declared)
                    ? (lang === 'ru' ? ' · вручную' : ' · manual') : (lang === 'ru' ? ' · каталог' : ' · catalog')}</small>}
                </dd>
                <dt>{t('models.limitChosen')}</dt>
                <dd data-testid="limit-chosen">{formatNumber(limits.chosen, lang)}</dd>
                <dt>{t('models.limitReserve')}</dt>
                <dd data-testid="limit-reserve">{formatNumber(limits.reserve, lang)}</dd>
                <dt>{t('models.limitEffectiveContext')}</dt>
                <dd data-testid="limit-effective-context">
                  {formatNumber(limits.effective_context, lang)}
                </dd>
                <dt>{t('models.limitEffectivePrompt')} ({lang === 'ru' ? 'оценка' : 'estimate'})</dt>
                <dd data-testid="limit-effective-prompt">
                  {formatNumber(limits.effective_prompt, lang)}
                </dd>
                <dt>{t('models.limitLimitedBy')}</dt>
                <dd data-testid="limit-limited-by">
                  {config?.runtime_context === limits.effective_context && limits.chosen > limits.effective_context
                    ? (lang === 'ru' ? 'Подключение' : 'Connection')
                    : limits.limited_by === 'policy'
                    ? t('models.limitByPolicy')
                    : limits.declared === null
                      ? t('models.limitByManual')
                      : t('models.limitByModel')}
                </dd>
                <dt>{t('models.limitMaxOutputModel')}</dt>
                <dd data-testid="limit-max-output-model">
                  {limits.max_output.model === null
                    ? t('models.limitUnknown')
                    : formatNumber(limits.max_output.model, lang)}
                </dd>
                <dt>{t('models.limitMaxOutputProvider')}</dt>
                <dd data-testid="limit-max-output-provider">
                  {limits.max_output.provider == null ? '—' : formatNumber(limits.max_output.provider, lang)}
                </dd>
                <dt>{t('models.limitMaxOutputColleague')}</dt>
                <dd data-testid="limit-max-output-colleague">
                  {limits.max_output.colleague === null
                    ? t('models.limitUnknown')
                    : formatNumber(limits.max_output.colleague, lang)}
                </dd>
                <dt>{t('models.limitMaxOutputEffective')}</dt>
                <dd data-testid="limit-max-output-effective">
                  {formatNumber(limits.max_output.effective, lang)}
                </dd>
              </dl>
              </details>
            </div>

            <details
              className="pm-advanced pm-testing"
              data-testid="pm-model-testing"
              open={testingOpen}
              onToggle={(event) =>
                setTestingOpen((event.target as HTMLDetailsElement).open)
              }
            >
              <summary>{t('models.testingSection')}</summary>
              <div className="stack pm-testing-body">
                <p className="notice" data-testid="pm-model-test-warn">
                  {t('models.testWarn')}
                </p>
                {dirty ? (
                  <p
                    className="notice pm-inline-warn"
                    role="status"
                    data-testid="pm-model-test-saved-only"
                  >
                    {t('models.testSavedOnly')}
                  </p>
                ) : null}
                {!serverConfig ? (
                  <p className="muted" data-testid="pm-model-test-save-first">
                    {t('models.testSaveFirst')}
                  </p>
                ) : !canTest ? (
                  <p className="muted">{t('models.testUnavailable')}</p>
                ) : null}
                <div className="pm-testing-actions">
                  <Button
                    onClick={() => setConfirmTest(true)}
                    disabled={!canTest || testing}
                    title={
                      canTest ? t('models.testWarnShort') : t('models.testUnavailable')
                    }
                    data-testid="pm-model-test-inline"
                  >
                    {testing ? t('models.testingModel') : t('models.runTest')}
                  </Button>
                </div>
                {testing ? (
                  <p
                    className="notice"
                    role="status"
                    aria-live="polite"
                    data-testid="pm-model-test-running"
                  >
                    {t('models.testingModel')}
                  </p>
                ) : testResult ? (
                  <div
                    className="pm-test-result"
                    data-testid="pm-model-test-result"
                    data-ok={testResult.ok ? 'true' : 'false'}
                  >
                    <StatusPill
                      tone={testResult.ok ? 'good' : 'bad'}
                      label={
                        testResult.ok
                          ? t('models.testPassed')
                          : t('models.testNotPassed')
                      }
                    />
                    <dl className="pm-limits-grid">
                      {testResult.checked_at ? (
                        <>
                          <dt>{t('models.testCheckedAt')}</dt>
                          <dd>
                            <time dateTime={testResult.checked_at}>
                              {new Date(testResult.checked_at).toLocaleString(lang)}
                            </time>
                          </dd>
                        </>
                      ) : null}
                      {testResult.duration_ms !== undefined ? (
                        <>
                          <dt>{t('models.testDuration')}</dt>
                          <dd data-testid="pm-model-test-duration">
                            {formatDuration(testResult.duration_ms, lang)}
                          </dd>
                        </>
                      ) : null}
                      {!testResult.ok ? (
                        <>
                          <dt>{t('models.testReason')}</dt>
                          <dd data-testid="pm-model-test-reason">
                            {checkReasonText(testResult.error_code, t)}
                          </dd>
                          {testResult.error_code ? (
                            <>
                              <dt>{t('models.testCode')}</dt>
                              <dd data-testid="pm-model-test-code">
                                {testResult.error_code}
                              </dd>
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </dl>
                    {dirty && <p className="hint" data-testid="pm-model-test-version">
                      {t('models.testSavedVersion')}
                    </p>}
                  </div>
                ) : null}
              </div>
            </details>
          </div>
        ) : null}

        {section === 'caps' ? (
          <div className="stack">
            <ul className="pm-caps-list" data-testid="pm-model-caps">
              {CAPABILITY_KEYS.map(({ key, label }) => {
                const status = capabilityStatus(serverConfig?.capabilities ?? {}, key);
                return (
                  <li key={key} data-testid={`cap-${key}`}>
                    <span className="pm-key">{t(label)}</span>
                    <span className="pm-value" data-testid={`cap-${key}-status`}>
                      <StatusPill
                        tone={
                          status === 'supported'
                            ? 'good'
                            : status === 'unsupported'
                              ? 'bad'
                              : 'wait'
                        }
                        label={t(CAP_STATUS_KEY[status])}
                      />
                    </span>
                  </li>
                );
              })}
            </ul>
            <p className="hint" role="status">
              {t('models.capsNote')}
            </p>
          </div>
        ) : null}

        {section === 'prices' ? (
          <div className="stack">
            {subscriptionModel ? (
              <>
                <p
                  className="notice"
                  data-testid="pm-model-subscription-note"
                  role="status"
                >
                  {t('models.subscriptionPriceNote')}
                </p>
                <p className="hint">{t('models.subscriptionPriceHelp')}</p>
              </>
            ) : (
              <>
                <div className="pm-field pm-check-row">
                  <label htmlFor="pm-model-free">
                    <input
                      id="pm-model-free"
                      type="checkbox"
                      checked={freeModel}
                      onChange={(event) => toggleFree(event.target.checked)}
                      data-testid="pm-model-free"
                    />
                    <span>{t('models.freeModel')}</span>
                  </label>
                </div>
                {!freeModel && <p className="hint" data-testid="pm-model-free-hint">
                  {t('models.freeModelHelp')}
                </p>}

                {!freeModel ? (
                  <>
                    <div className="pm-form-grid">
                      <div className="pm-field">
                        <label htmlFor="pm-model-currency">
                          {t('models.currency')}
                        </label>
                        <select
                          id="pm-model-currency"
                          value={currency}
                          onChange={(event) => setCurrency(event.target.value)}
                          data-testid="pm-model-currency"
                        >
                          <option value="USD">USD</option>
                          <option value="EUR">EUR</option>
                          {currency !== 'USD' && currency !== 'EUR' ? (
                            <option value={currency}>{currency}</option>
                          ) : null}
                        </select>
                      </div>
                      <div className="pm-field">
                        <label htmlFor="pm-model-price-unit">
                          {t('models.priceUnit')}
                        </label>
                        <select
                          id="pm-model-price-unit"
                          value={priceUnit}
                          onChange={(event) =>
                            setPriceUnitSynced(event.target.value as PriceUnit)
                          }
                          data-testid="pm-model-price-unit"
                        >
                          <option value="1k">{t('models.unitPer1k')}</option>
                          <option value="1M">{t('models.unitPer1M')}</option>
                        </select>
                      </div>
                    </div>
                    <div className="pm-form-grid">
                      <div className="pm-field">
                        <label htmlFor="pm-model-cost-in">
                          {priceUnit === '1k'
                            ? t('models.costIn')
                            : t('models.costInPer1M')}
                        </label>
                        <input
                          id="pm-model-cost-in"
                          type="text"
                          inputMode="decimal"
                          value={costInText}
                          placeholder={t('models.costUnknownPlaceholder')}
                          onChange={(event) => setRawIn(event.target.value)}
                          aria-invalid={costInInvalid}
                          data-testid="pm-model-cost-in"
                        />
                      </div>
                      <div className="pm-field">
                        <label htmlFor="pm-model-cost-out">
                          {priceUnit === '1k'
                            ? t('models.costOut')
                            : t('models.costOutPer1M')}
                        </label>
                        <input
                          id="pm-model-cost-out"
                          type="text"
                          inputMode="decimal"
                          value={costOutText}
                          placeholder={t('models.costUnknownPlaceholder')}
                          onChange={(event) => setRawOut(event.target.value)}
                          aria-invalid={costOutInvalid}
                          data-testid="pm-model-cost-out"
                        />
                      </div>
                    </div>
                    {costInInvalid || costOutInvalid ? (
                      <p
                        className="notice pm-inline-error"
                        role="alert"
                        data-testid="pm-model-cost-error"
                      >
                        {t('models.errCostPrecision').replace(
                          '{digits}',
                          String(maxFractionDigits(priceUnit)),
                        )}
                      </p>
                    ) : null}
                  </>
                ) : null}
                {!freeModel && dirty && serverConfig ? (
                  <p className="hint" data-testid="pm-model-price-saved">
                    {t('models.priceSaved')
                      .replace('{in}', priceText(savedCostIn, serverConfig.currency, lang))
                      .replace(
                        '{out}',
                        priceText(savedCostOut, serverConfig.currency, lang),
                      )}
                  </p>
                ) : null}
              </>
            )}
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
              <ul className="pm-caps-list pm-colleagues-list">
                {users.map((colleague) => (
                  <li key={colleague.id} data-testid={`model-colleague-${colleague.id}`}>
                    <span className="pm-value pm-colleague-line">
                      <Avatar name={colleague.name} size={30} />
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
            <p className="hint" role="status" data-testid="pm-model-colleagues-hint">
              {t('models.colleaguesNote')}
            </p>
            <p className="hint">
              <Link className="link" to="/team">
                {t('models.colleaguesOpenTeam')}
              </Link>
            </p>
          </div>
        ) : null}
      </fieldset>

      <ConfirmDialog
        open={confirmTest}
        onClose={() => setConfirmTest(false)}
        onConfirm={() => void runTest()}
        title={t('models.testConfirmTitle')}
        description={
          dirty
            ? `${t('models.testWarn')} ${t('models.testSavedOnly')}`
            : t('models.testWarn')
        }
        confirmLabel={t('models.testConfirmAction')}
        cancelLabel={t('common.cancel')}
      />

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
