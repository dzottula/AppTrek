import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useLocation } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { ModelBudget, Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { ProjectManagement } from '../components/ProjectManagement';
import type { TranslationKey } from '../i18n/ru';
import { useProjects } from '../app/ProjectsProvider';
import { useScopeGuard } from '../app/useScopeGuard';
import { formatDateTime } from '../app/dates';
import { shortId, useParticipantLabels } from '../app/participantNames';
import {
  Avatar,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FormField,
  HelpHint,
  LoadingState,
  SettingsActionBar,
} from '../shared/ui';
import { HarnessTokens } from './HarnessTokens';
import { RepositoryPanel } from './RepositoryPanel';

type GroupId =
  | 'general'
  | 'rules'
  | 'security'
  | 'budget'
  | 'integrations'
  | 'context'
  | 'lifecycle';

const GROUPS: Array<{ id: GroupId; labelKey: TranslationKey }> = [
  { id: 'general', labelKey: 'pset.group.general' },
  { id: 'rules', labelKey: 'pset.group.rules' },
  { id: 'security', labelKey: 'pset.group.security' },
  { id: 'budget', labelKey: 'pset.group.budget' },
  { id: 'integrations', labelKey: 'pset.group.integrations' },
  { id: 'context', labelKey: 'pset.group.context' },
  { id: 'lifecycle', labelKey: 'pset.group.lifecycle' },
];

function limitIsValid(value: string): boolean {
  if (!/^\d+([.,]\d+)?$/.test(value.trim())) {
    return false;
  }
  return Number(value.replace(',', '.')) > 0;
}

export function ProjectSettings() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t, lang } = useI18n();
  const client = useApiClient();
  const { reload: reloadProjects } = useProjects();

  const {search} = useLocation();
  const initialGroup = new URLSearchParams(search).get('section') === 'integrations' ? 'integrations' : 'general';
  const [group, setGroup] = useState<GroupId>(initialGroup);
  useEffect(()=>setGroup(initialGroup),[initialGroup,id]);
  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [budget, setBudget] = useState<ModelBudget | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetDenied, setBudgetDenied] = useState(false);

  const [limitInput, setLimitInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [archiveNote, setArchiveNote] = useState(false);

  // Защита от гонок при смене проекта (CR-03): сохранение бюджета и архивация
  // выполняются только в актуальном scope, поздние ответы не применяются.
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${id ?? ''}`;

  // Смена scope сбрасывает проект, бюджет, черновик лимита и заметки.
  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setBudget(null);
    setBudgetError(null);
    setBudgetDenied(false);
    setLimitInput('');
    setSaveError(null);
    setSavedNote(false);
    setConfirmArchive(false);
    setArchiveError(null);
    setArchiveNote(false);
  }, [id]);

  const canManage =
    project !== null && (project.role === 'owner' || project.role === 'admin');

  // Имя владельца, когда список участников доступен; иначе честный короткий ID.
  const ownerLabels = useParticipantLabels();
  const ownerValue = project?.owner_participant_id
    ? (ownerLabels?.get(project.owner_participant_id) ??
      shortId(project.owner_participant_id))
    : '—';

  const applyBudget = useCallback((value: ModelBudget | null) => {
    setBudget(value);
    setLimitInput(value ? value.limit_amount : '');
    setSaveError(null);
    setSavedNote(false);
  }, []);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope);
    setLoading(true);
    setProjectError(null);
    setBudgetError(null);
    setBudgetDenied(false);

    const [projectRes, budgetRes] = await Promise.allSettled([
      client.getProject(id),
      client.getProjectBudget(id),
    ]);
    if (!isLive(scope, attempt)) {
      return;
    }

    if (projectRes.status === 'fulfilled') {
      setProject(projectRes.value);
    } else {
      setProject(null);
      setProjectError(describeApiError(projectRes.reason, t).message);
    }

    if (budgetRes.status === 'fulfilled') {
      applyBudget(budgetRes.value);
    } else {
      const described = describeApiError(budgetRes.reason, t);
      setBudget(null);
      setLimitInput('');
      setBudgetDenied(
        described.code === 'http_403' || described.code === 'insufficient_role',
      );
      setBudgetError(described.message);
    }
    setLoading(false);
  }, [applyBudget, client, id, t, enter, isLive, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const budgetDirty = useMemo(() => {
    if (budget === null || !limitIsValid(limitInput)) {
      return false;
    }
    return Number(limitInput.replace(',', '.')) !== Number(budget.limit_amount);
  }, [budget, limitInput]);

  async function onSaveBudget() {
    if (!id || budget === null || !budgetDirty || !limitIsValid(limitInput)) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSavedNote(false);
    try {
      const updated = await client.putProjectBudget(id, {
        limit_amount: Number(limitInput.replace(',', '.')),
        currency: budget.currency,
      });
      // Success is reflected only after the server confirms it — and only
      // while the settings still belong to the project the user opened.
      if (!scopeMatches(scope)) {
        return;
      }
      setBudget(updated);
      setLimitInput(updated.limit_amount);
      setSavedNote(true);
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setSaveError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setSaving(false);
      }
    }
  }

  function onCancelBudget() {
    applyBudget(budget);
  }

  async function onArchive() {
    if (!id || !project) {
      return;
    }
    if (!scopeMatches(scope)) {
      return;
    }
    setArchiving(true);
    setArchiveError(null);
    try {
      const updated = await client.archiveProject(id, {
        expected_version: project.version,
      });
      if (!scopeMatches(scope)) {
        return;
      }
      setProject(updated);
      setConfirmArchive(false);
      setArchiveNote(true);
      reloadProjects();
    } catch (err) {
      if (!scopeMatches(scope)) {
        return;
      }
      setArchiveError(describeApiError(err, t).message);
    } finally {
      if (scopeMatches(scope)) {
        setArchiving(false);
      }
    }
  }

  const activeGroup = GROUPS.find((entry) => entry.id === group)!;
  const editable = group === 'budget' && budget !== null;

  const barExplanation = !editable
    ? group === 'lifecycle'
      ? archiveNote
        ? t('pset.archiveDone')
        : t('pset.nothingToSave')
      : t('pset.nothingToSave')
    : savedNote
      ? t('gateway.budget.saved')
      : null;

  if (loading) {
    return <LoadingState label={t('common.loading')} />;
  }

  if (!project) {
    return (
      <div className="stack">
        <h1>{t('pset.title')}</h1>
        <ErrorState
          description={projectError ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-head">
        <div className="row">
          <Avatar name={project.name} />
          <div>
            <h1>{t('pset.title')}</h1>
            <p className="muted">
              {project.name} · {t('pset.subtitle')}
            </p>
          </div>
        </div>
      </div>

      {(group !== 'rules' || !project.management) && <SettingsActionBar
        onCancel={editable ? onCancelBudget : () => undefined}
        cancelLabel={t('common.cancel')}
        onSave={() => void onSaveBudget()}
        saveLabel={t('pset.save')}
        savePending={saving}
        saveDisabled={!editable || !budgetDirty || !limitIsValid(limitInput) || !canManage}
      >
        {editable && !canManage ? (
          <span className="muted" role="status">
            {t('pset.budgetSaveDenied')}
          </span>
        ) : null}
        {editable && canManage && !budgetDirty && !savedNote && !saveError ? (
          <span className="muted">{t('pset.nothingToSave')}</span>
        ) : null}
        {saveError ? (
          <span className="notice" role="alert">
            {saveError}
          </span>
        ) : null}
        {savedNote ? (
          <span className="muted" role="status">
            {t('gateway.budget.saved')}
          </span>
        ) : null}
        {barExplanation && !editable && !saveError ? (
          <span className="muted" role="status">
            {barExplanation}
          </span>
        ) : null}
        {group === 'lifecycle' && !project.archived ? (
          <Button variant="danger" onClick={() => setConfirmArchive(true)}>
            {t('pset.archiveAction')}
          </Button>
        ) : null}
      </SettingsActionBar>}

      <div className="settings">
        <nav className="panel" aria-label={t('pset.title')}>
          {GROUPS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`nav ${entry.id === group ? 'active' : ''}`}
              aria-current={entry.id === group ? 'true' : undefined}
              onClick={() => setGroup(entry.id)}
            >
              {t(entry.labelKey)}
            </button>
          ))}
        </nav>

        <div className="panel">
          <h2>{t(activeGroup.labelKey)}</h2>

          {group === 'general' ? (
            <>
              {/* Значения с объяснением отсутствующей функции, а не мёртвые
                  поля ввода (CR-16). */}
              <div className="setting">
                <span className="setting-label">{t('pset.name')}</span>
                <p className="setting-value">{project.name}</p>
              </div>
              <div className="setting">
                <span className="setting-label">{t('pset.slug')}</span>
                <p className="setting-value">{project.slug}</p>
              </div>
              <div className="setting">
                <span className="setting-label">{t('projects.description')}</span>
                <p className="setting-value">
                  {project.description || '—'}
                </p>
              </div>
              <div className="setting">
                <span className="setting-label">{t('pset.status')}</span>
                <p className="setting-value">
                  {project.archived
                    ? t('project.status.archived')
                    : t('project.status.active')}
                </p>
              </div>
              <div className="setting">
                <span className="setting-label">{t('pset.owner')}</span>
                <p className="setting-value">{ownerValue}</p>
              </div>
              <p className="hint" role="status">
                {t('pset.generalNote')}
              </p>
            </>
          ) : null}

          {group === 'rules' ? (
            <>
              <ProjectManagement project={project} refresh={load} />
              <p className="muted">{t('pset.rulesIntro')}</p>
              <div className="setting">
                <label>
                  <span>{t('pset.rulesFormality')}</span>
                  <HelpHint text={t('pset.rulesFormalityHelp')} />
                </label>
                <p className="muted">L0 · L1 · L2</p>
              </div>
              <ul className="event-list">
                <li className="event-item">{t('pset.rulesRisk')}</li>
                <li className="event-item">{t('pset.rulesAutonomy')}</li>
                <li className="event-item">{t('pset.rulesReviewDepth')}</li>
                <li className="event-item">{t('pset.rulesMerge')}</li>
                <li className="event-item">{t('pset.rulesComplexity')}</li>
              </ul>
              <p className="hint" role="status">
                {t('pset.rulesNote')}
              </p>
            </>
          ) : null}

          {group === 'security' ? (
            <>
              <p className="muted">{t('pset.securityIntro')}</p>
              <p>
                <Link className="link" to={`/projects/${project.id}/team`}>
                  {t('pset.securityTeam')}
                </Link>
              </p>
              <p className="hint" role="status">
                {t('pset.securityNote')}
              </p>
            </>
          ) : null}

          {group === 'budget' ? (
            <>
              {budgetDenied ? (
                <ErrorState description={t('pset.budgetLoadDenied')} />
              ) : budgetError && budget === null ? (
                <ErrorState
                  description={budgetError}
                  onRetry={() => void load()}
                  retryLabel={t('common.retry')}
                />
              ) : budget === null ? (
                <>
                  <EmptyState description={t('pset.budgetMissing')} />
                  <p className="hint" role="status">
                    {t('pset.budgetSaveDenied')}
                  </p>
                </>
              ) : (
                <>
                  <FormField
                    label={t('gateway.budget.limit')}
                    htmlFor="pset-budget-limit"
                    unit={budget.currency}
                    error={
                      limitInput !== '' && !limitIsValid(limitInput)
                        ? t('pset.budgetLimitInvalid')
                        : undefined
                    }
                    help={t('pset.budgetHelp')}
                  >
                    <input
                      id="pset-budget-limit"
                      value={limitInput}
                      onChange={(event) => {
                        setLimitInput(event.target.value);
                        setSavedNote(false);
                        setSaveError(null);
                      }}
                      inputMode="decimal"
                    />
                  </FormField>
                  <div className="metrics">
                    <div className="panel metric">
                      <small>{t('gateway.budget.spent')}</small>
                      <strong>
                        {budget.spent_amount} {budget.currency}
                      </strong>
                      {Number(budget.limit_amount) > 0 ? (
                        <>
                          <div
                            className="bar"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.min(
                              100,
                              Math.round(
                                (Number(budget.spent_amount) /
                                  Number(budget.limit_amount)) *
                                  100,
                              ),
                            )}
                          >
                            <i
                              style={{
                                width: `${Math.min(
                                  100,
                                  Math.round(
                                    (Number(budget.spent_amount) /
                                      Number(budget.limit_amount)) *
                                      100,
                                  ),
                                )}%`,
                              }}
                            />
                          </div>
                        </>
                      ) : (
                        <small className="muted">{t('ps.notCalculated')}</small>
                      )}
                    </div>
                  </div>
                  <p className="muted">
                    {t('pset.budgetUpdated')}: {formatDateTime(budget.updated_at, lang)}
                  </p>
                </>
              )}
            </>
          ) : null}

          {group === 'integrations' ? (
            <>
              <p className="muted">{t('pset.integrationsNote')}</p>
              {id ? <RepositoryPanel projectId={id} /> : null}
              {id ? <HarnessTokens key={id} projectId={id} /> : null}
            </>
          ) : null}

          {group === 'context' ? (
            <p className="hint" role="status">
              {t('pset.contextNote')}
            </p>
          ) : null}

          {group === 'lifecycle' ? (
            <>
              <div className="setting">
                <span className="setting-label">{t('pset.lifecycleStatus')}</span>
                <p className="setting-value">
                  {project.archived
                    ? t('pset.archived')
                    : t('pset.active')}
                </p>
              </div>
              {archiveNote ? (
                <p className="notice" role="status">
                  {t('pset.archiveDone')}
                </p>
              ) : null}
              {archiveError ? <ErrorState description={archiveError} /> : null}
              {project.archived ? (
                <>
                  <p className="hint" role="status">
                    {t('pset.archivedNote')}
                  </p>
                  <p>
                    <Link className="link" to="/projects">
                      {t('pset.openCatalog')}
                    </Link>
                  </p>
                </>
              ) : (
                <p className="muted">{t('pset.archiveText')}</p>
              )}
            </>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmArchive}
        onClose={() => setConfirmArchive(false)}
        onConfirm={() => void onArchive()}
        title={t('pset.archiveTitle')}
        description={`${project.name}: ${t('pset.archiveText')}`}
        confirmLabel={t('pset.archiveConfirm')}
        cancelLabel={t('common.cancel')}
        danger
        pending={archiving}
      />
    </div>
  );
}
