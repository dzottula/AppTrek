import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { useTheme } from '../theme/ThemeProvider';
import { useProjects } from '../app/ProjectsProvider';
import { useAsyncData } from '../app/useAsyncData';
import { useInstallationBudget } from '../app/settings/useInstallationBudget';
import { ProvidersModelsSection } from '../app/settings/ProvidersModels';
import { BudgetSection } from '../app/settings/BudgetSection';
import { SecuritySection } from '../app/settings/SecuritySection';
import { DiagnosticsSection } from '../app/settings/DiagnosticsSection';
import { DashaSection } from '../app/settings/DashaSection';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  HelpHint,
  LoadingState,
  SettingsActionBar,
} from '../shared/ui';

export type SettingsSectionId =
  | 'interface'
  | 'account'
  | 'notifications'
  | 'general'
  | 'models'
  | 'dasha'
  | 'integrations'
  | 'security'
  | 'rules'
  | 'budget'
  | 'storage'
  | 'audit'
  | 'diagnostics'
  | 'about';

const PERSONAL_SECTIONS: Array<{
  id: SettingsSectionId;
  labelKey: TranslationKey;
}> = [
  { id: 'interface', labelKey: 'settings.group.interface' },
  { id: 'account', labelKey: 'settings.group.account' },
  { id: 'notifications', labelKey: 'settings.group.notifications' },
];

const ADMIN_SECTIONS: Array<{
  id: SettingsSectionId;
  labelKey: TranslationKey;
}> = [
  { id: 'general', labelKey: 'settings.group.general' },
  { id: 'models', labelKey: 'settings.group.models' },
  { id: 'dasha', labelKey: 'settings.group.dasha' },
  { id: 'integrations', labelKey: 'settings.group.integrations' },
  { id: 'security', labelKey: 'settings.group.security' },
  { id: 'rules', labelKey: 'settings.group.rules' },
  { id: 'budget', labelKey: 'settings.group.budget' },
  { id: 'storage', labelKey: 'settings.group.storage' },
  { id: 'audit', labelKey: 'settings.group.audit' },
  { id: 'diagnostics', labelKey: 'settings.group.diagnostics' },
  { id: 'about', labelKey: 'settings.group.about' },
];

const RULE_TERMS: Array<[TranslationKey, TranslationKey]> = [
  ['settings.rulesTermRisk', 'pset.rulesRisk'],
  ['settings.rulesTermAutonomy', 'pset.rulesAutonomy'],
  ['settings.rulesTermReviewDepth', 'pset.rulesReviewDepth'],
  ['settings.rulesTermMerge', 'pset.rulesMerge'],
  ['settings.rulesTermComplexity', 'pset.rulesComplexity'],
];

function isInstanceAdmin(
  memberships: { scope_kind: string; role: string }[],
): boolean {
  return memberships.some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );
}

function kindLabelKey(kind: string): TranslationKey {
  if (kind === 'human') {
    return 'pt.kindHuman';
  }
  if (kind === 'ai') {
    return 'pt.kindAi';
  }
  return 'pt.kindUnknown';
}

function readTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '—';
  } catch {
    return '—';
  }
}

function InterfaceSection() {
  const { t, lang, setLang } = useI18n();
  const { theme, setTheme } = useTheme();
  const timezone = useMemo(readTimezone, []);

  return (
    <div className="stack">
      <div className="setting">
        <label>
          <span>{t('pf.theme')}</span>
        </label>
        <div className="row-actions" role="group" aria-label={t('pf.theme')}>
          <Button
            aria-pressed={theme === 'dark'}
            data-testid="settings-theme-dark"
            onClick={() => setTheme('dark')}
          >
            {t('pf.themeDark')}
          </Button>
          <Button
            aria-pressed={theme === 'light'}
            data-testid="settings-theme-light"
            onClick={() => setTheme('light')}
          >
            {t('pf.themeLight')}
          </Button>
        </div>
      </div>
      <div className="setting">
        <label>
          <span>{t('pf.language')}</span>
        </label>
        <div className="row-actions" role="group" aria-label={t('pf.language')}>
          <Button
            aria-pressed={lang === 'ru'}
            data-testid="settings-lang-ru"
            onClick={() => setLang('ru')}
          >
            {t('settings.langRu')}
          </Button>
          <Button
            aria-pressed={lang === 'en'}
            data-testid="settings-lang-en"
            onClick={() => setLang('en')}
          >
            {t('settings.langEn')}
          </Button>
        </div>
      </div>
      <div className="setting">
        <label htmlFor="settings-timezone">
          <span>{t('pf.timezone')}</span>
        </label>
        <input id="settings-timezone" value={timezone} readOnly />
        <p className="hint">{t('pf.timezoneNote')}</p>
      </div>
      <p className="hint" role="status">
        {t('pf.notificationsMissing')}
      </p>
    </div>
  );
}

function AccountSection() {
  const { t } = useI18n();
  const { session } = useAuth();
  const participant = session?.participant;

  if (!participant) {
    return <LoadingState label={t('common.loading')} />;
  }

  return (
    <div className="stack">
      <div className="setting">
        <label htmlFor="settings-account-name">
          <span>{t('pf.fieldName')}</span>
        </label>
        <input id="settings-account-name" value={participant.display_name} readOnly />
      </div>
      <div className="setting">
        <label htmlFor="settings-account-handle">
          <span>{t('pf.fieldHandle')}</span>
        </label>
        <input id="settings-account-handle" value={`@${participant.handle}`} readOnly />
      </div>
      <div className="setting">
        <label htmlFor="settings-account-kind">
          <span>{t('pf.fieldKind')}</span>
        </label>
        <input
          id="settings-account-kind"
          value={t(kindLabelKey(participant.kind))}
          readOnly
        />
      </div>
      <div className="setting">
        <label htmlFor="settings-account-totp">
          <span>{t('pf.totp')}</span>
        </label>
        <input
          id="settings-account-totp"
          value={session?.totp_enabled ? t('pf.totpEnabled') : t('pf.totpDisabled')}
          readOnly
        />
      </div>
      <p>
        <Link className="link" to="/profile" data-testid="settings-open-profile">
          {t('settings.openProfile')}
        </Link>
      </p>
      <p className="hint" role="status">
        {t('settings.accountApiMissing')}
      </p>
    </div>
  );
}

function NotificationsSection() {
  const { t } = useI18n();
  return (
    <div className="stack">
      <EmptyState description={t('pf.notificationsMissing')} />
    </div>
  );
}

function GeneralSection() {
  const { t } = useI18n();
  const client = useApiClient();
  const version = useAsyncData(() => client.getVersion(), [client]);

  if (version.loading) {
    return <LoadingState label={t('common.loading')} />;
  }
  if (version.error) {
    return (
      <div className="stack">
        <ErrorState
          description={t('common.error')}
          onRetry={version.reload}
          retryLabel={t('common.retry')}
        />
        <p className="hint" role="status">
          {t('settings.generalNote')}
        </p>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="setting">
        <label htmlFor="settings-general-name">
          <span>{t('settings.instanceName')}</span>
        </label>
        <input id="settings-general-name" value={t('app.name')} readOnly />
      </div>
      <div className="setting">
        <label htmlFor="settings-general-version">
          <span>{t('status.version')}</span>
        </label>
        <input
          id="settings-general-version"
          value={version.data?.version ?? '—'}
          readOnly
        />
      </div>
      <div className="setting">
        <label htmlFor="settings-general-env">
          <span>{t('settings.environment')}</span>
        </label>
        <input
          id="settings-general-env"
          value={version.data?.environment ?? '—'}
          readOnly
        />
      </div>
      <p className="hint" role="status">
        {t('settings.generalNote')}
      </p>
    </div>
  );
}

function IntegrationsSection() {
  const { t } = useI18n();
  const { projects, error } = useProjects();

  return (
    <div className="stack">
      <p className="muted">{t('settings.integrationsNote')}</p>
      {error ? <ErrorState description={error} /> : null}
      {!error && projects.length === 0 ? (
        <EmptyState description={t('settings.integrationsEmpty')} />
      ) : null}
      <ul className="event-list">
        {projects.map((project) => (
          <li key={project.id} className="event-item row-head">
            <span>{project.name}</span>
            <Link className="link" to={`/projects/${project.id}/settings`}>
              {t('settings.integrationsOpen')}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RulesSection() {
  const { t } = useI18n();
  return (
    <div className="stack">
      <p className="muted">{t('pset.rulesIntro')}</p>
      <div className="setting">
        <label>
          <span>{t('pset.rulesFormality')}</span>
          <HelpHint text={t('pset.rulesFormalityHelp')} />
        </label>
        <p className="muted">L0 · L1 · L2</p>
      </div>
      {RULE_TERMS.map(([termKey, helpKey]) => (
        <div className="setting" key={termKey}>
          <label>
            <span>{t(termKey)}</span>
            <HelpHint text={t(helpKey)} />
          </label>
        </div>
      ))}
      <div className="setting">
        <label htmlFor="settings-message-limit">
          <span>{t('settings.rulesMessageLimit')}</span>
          <HelpHint text={t('settings.rulesMessageLimitHelp')} />
        </label>
        <input id="settings-message-limit" value="" placeholder="—" readOnly />
        <p className="hint" role="status">
          {t('settings.rulesMessageLimitDemo')}
        </p>
      </div>
      <p className="hint" role="status">
        {t('pset.rulesNote')}
      </p>
    </div>
  );
}

function StorageSection() {
  const { t } = useI18n();
  return (
    <div className="stack">
      <EmptyState description={t('settings.storageIntro')} />
      <p className="hint" role="status">
        {t('settings.storageScope')}
      </p>
    </div>
  );
}

function AuditSection() {
  const { t } = useI18n();
  return <Link className="link" to="/logs?tab=audit">{t('nav.logs')} · {t('settings.group.audit')}</Link>;
}

function AboutSection() {
  const { t } = useI18n();
  const client = useApiClient();
  const version = useAsyncData(() => client.getVersion(), [client]);

  return (
    <div className="stack">
      <div className="setting">
        <label htmlFor="settings-about-name">
          <span>{t('app.name')}</span>
        </label>
        <input id="settings-about-name" value={t('app.name')} readOnly />
      </div>
      <div className="setting">
        <label htmlFor="settings-about-version">
          <span>{t('status.version')}</span>
        </label>
        <input
          id="settings-about-version"
          value={
            version.loading
              ? t('common.loading')
              : version.error
                ? t('status.error')
                : version.data?.version ?? '—'
          }
          readOnly
        />
      </div>
      <div className="setting">
        <label htmlFor="settings-about-env">
          <span>{t('settings.environment')}</span>
        </label>
        <input
          id="settings-about-env"
          value={
            version.loading
              ? t('common.loading')
              : version.error
                ? t('status.error')
                : version.data?.environment ?? '—'
          }
          readOnly
        />
      </div>
      <p className="hint" role="status">
        {t('settings.aboutNote')}
      </p>
    </div>
  );
}

/**
 * Global settings page: personal groups for everyone, system management for
 * the installation administrator. The active group lives in the URL query
 * (?section=…) so links from other screens keep working. The sticky action
 * bar stays on top for every group; editing is real only where a server API
 * exists (today — the installation budget).
 */
export function Settings() {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const admin = isInstanceAdmin(session?.memberships ?? []);
  const allowed: SettingsSectionId[] = admin
    ? [...PERSONAL_SECTIONS, ...ADMIN_SECTIONS].map((entry) => entry.id)
    : PERSONAL_SECTIONS.map((entry) => entry.id);

  const requested = searchParams.get('section') as SettingsSectionId | null;
  const active: SettingsSectionId =
    requested && allowed.includes(requested) ? requested : 'interface';

  const budget = useInstallationBudget(client, t, admin && active === 'budget');
  const [refreshTick, setRefreshTick] = useState(0);
  const [pendingSection, setPendingSection] = useState<SettingsSectionId | null>(
    null,
  );

  const budgetEditable = admin && active === 'budget' && budget.phase === 'ready';
  const canRefresh =
    active === 'models' || active === 'budget' || active === 'diagnostics';

  function requestSection(next: SettingsSectionId) {
    if (next === active) {
      return;
    }
    // A dirty budget draft is never lost silently: leaving requires
    // an explicit confirmation, and cancelling the dialog stays put.
    if (budgetEditable && budget.dirty) {
      setPendingSection(next);
      return;
    }
    setSearchParams({ section: next });
  }

  function confirmLeave() {
    budget.cancel();
    const target = pendingSection;
    setPendingSection(null);
    if (target) {
      setSearchParams({ section: target });
    }
  }

  const activeLabel =
    [...PERSONAL_SECTIONS, ...ADMIN_SECTIONS].find(
      (entry) => entry.id === active,
    )?.labelKey ?? 'settings.group.interface';

  return (
    <div className="stack">
      <div>
        <h1>{t('settings.title')}</h1>
        <p className="muted">{t('settings.subtitle')}</p>
      </div>

      <SettingsActionBar
        onCancel={budgetEditable ? budget.cancel : () => undefined}
        cancelDisabled={!budgetEditable}
        cancelLabel={t('common.cancel')}
        onSave={budgetEditable ? budget.save : () => undefined}
        saveLabel={t('pset.save')}
        savePending={budget.saving}
        saveDisabled={!budgetEditable || !budget.dirty || !budget.limitValid}
      >
        {canRefresh ? (
          <Button
            onClick={() => setRefreshTick((value) => value + 1)}
            data-testid="settings-refresh"
          >
            {t('gateway.refresh')}
          </Button>
        ) : null}
        {budget.saveError ? (
          <span className="notice" role="alert">
            {budget.saveError}
          </span>
        ) : null}
        {budgetEditable && budget.savedNote ? (
          <span className="muted" role="status">
            {t('gateway.budget.saved')}
          </span>
        ) : null}
        {!budgetEditable ? (
          <span className="muted" role="status">
            {t('pset.nothingToSave')}
          </span>
        ) : null}
        {budgetEditable && !budget.dirty && !budget.savedNote && !budget.saveError ? (
          <span className="muted" role="status">
            {t('pset.nothingToSave')}
          </span>
        ) : null}
      </SettingsActionBar>

      <div className="settings">
        <nav className="panel" aria-label={t('settings.title')}>
          <div className="section">{t('settings.personalSection')}</div>
          {PERSONAL_SECTIONS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`nav ${entry.id === active ? 'active' : ''}`}
              aria-current={entry.id === active ? 'true' : undefined}
              onClick={() => requestSection(entry.id)}
            >
              {t(entry.labelKey)}
            </button>
          ))}
          <div className="section">{t('settings.systemSection')}</div>
          {admin ? (
            ADMIN_SECTIONS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={`nav ${entry.id === active ? 'active' : ''}`}
                aria-current={entry.id === active ? 'true' : undefined}
                onClick={() => requestSection(entry.id)}
              >
                {t(entry.labelKey)}
              </button>
            ))
          ) : (
            <p className="muted">{t('settings.systemAdminOnly')}</p>
          )}
        </nav>

        <div className="panel" data-testid="settings-section">
          <h2>{t(activeLabel)}</h2>
          {active === 'interface' ? <InterfaceSection /> : null}
          {active === 'account' ? <AccountSection /> : null}
          {active === 'notifications' ? <NotificationsSection /> : null}
          {active === 'general' ? <GeneralSection /> : null}
          {active === 'models' ? <ProvidersModelsSection refreshTick={refreshTick} /> : null}
          {active === 'dasha' ? <DashaSection /> : null}
          {active === 'integrations' ? <IntegrationsSection /> : null}
          {active === 'security' ? <SecuritySection /> : null}
          {active === 'rules' ? <RulesSection /> : null}
          {active === 'budget' ? (
            <BudgetSection budget={budget} refreshTick={refreshTick} />
          ) : null}
          {active === 'storage' ? <StorageSection /> : null}
          {active === 'audit' ? <AuditSection /> : null}
          {active === 'diagnostics' ? (
            <DiagnosticsSection refreshTick={refreshTick} />
          ) : null}
          {active === 'about' ? <AboutSection /> : null}
        </div>
      </div>

      <ConfirmDialog
        open={pendingSection !== null}
        onClose={() => setPendingSection(null)}
        onConfirm={confirmLeave}
        title={t('settings.budgetDirtyTitle')}
        description={t('settings.budgetDirtyText')}
        confirmLabel={t('settings.budgetDirtyLeave')}
        cancelLabel={t('settings.budgetDirtyStay')}
        danger
      />
    </div>
  );
}
