import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { describeApiError } from '../../../api/errors';
import type {
  Colleague,
  ColleagueRevision,
  ModelConfig,
} from '../../../api/types';
import { useApiClient, useAuth } from '../../../auth/AuthProvider';
import { formatDateTime } from '../../../app/dates';
import { nameFor, useParticipantNames } from '../../../app/participantNames';
import { ErrorBanner } from '../../../components/ErrorBanner';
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

const HONEST_TABS: TranslationKey[] = [
  'cp.tabStats',
  'cp.tabProjects',
  'cp.tabSkills',
  'cp.tabMemory',
  'cp.tabExperience',
];

type PanelTab = 'cp.tabProfile' | 'cp.tabConfig' | (typeof HONEST_TABS)[number];

const TAB_KEYS: TranslationKey[] = [
  'cp.tabProfile',
  'cp.tabConfig',
  ...HONEST_TABS,
];

const COLLEAGUE_ROLE: Record<Colleague['role'], TranslationKey> = {
  system_secretary: 'colleagues.role.system_secretary',
  developer: 'colleagues.role.developer',
  reviewer: 'colleagues.role.reviewer',
};

function temperatureOf(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '—';
  }
  return String(value);
}

export function ColleaguePanel({ colleagueId }: { colleagueId: string }) {
  const { t, lang } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const names = useParticipantNames();

  const [tab, setTab] = useState<PanelTab>('cp.tabProfile');

  const [colleague, setColleague] = useState<Colleague | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [configs, setConfigs] = useState<ModelConfig[] | null>(null);
  const [revisions, setRevisions] = useState<ColleagueRevision[] | null>(null);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);

  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionPersona, setRevisionPersona] = useState('');
  const [revisionModel, setRevisionModel] = useState('');
  const [revisionTemperature, setRevisionTemperature] = useState('0.7');
  const [revisionMaxTokens, setRevisionMaxTokens] = useState('1024');
  const [revisionSaving, setRevisionSaving] = useState(false);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [revisionSaved, setRevisionSaved] = useState(false);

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

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    setColleague(null);
    setRevisions(null);
    setRevisionsError(null);
    setRevisionOpen(false);
    setRevisionSaved(false);
    setDisableError(null);
    setDisableDenied(false);
    void (async () => {
      try {
        const [loaded, configList, revisionList] = await Promise.all([
          client.getColleague(colleagueId),
          client.listModelConfigs().catch(() => null),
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
        setRevisions(revisionList);
        if (loaded.revision) {
          setRevisionPersona(loaded.revision.persona_text);
          setRevisionModel(loaded.revision.model_config_id);
          setRevisionTemperature(temperatureOf(loaded.revision.temperature));
          setRevisionMaxTokens(String(loaded.revision.max_tokens ?? 1024));
        } else if (configList && configList.length > 0) {
          setRevisionModel(configList[0].id);
        }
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
    if (!revisionModel) {
      return;
    }
    setRevisionSaving(true);
    setRevisionError(null);
    setRevisionSaved(false);
    try {
      await client.addColleagueRevision(colleagueId, {
        persona_text: revisionPersona.trim(),
        model_config_id: revisionModel,
        temperature: Number(revisionTemperature) || 0.7,
        max_tokens: Math.max(1, Math.trunc(Number(revisionMaxTokens) || 1024)),
      });
      setRevisionOpen(false);
      await refreshAll();
      setRevisionSaved(true);
    } catch (err) {
      setRevisionError(describeApiError(err, t).message);
    } finally {
      setRevisionSaving(false);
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
          <Avatar name={colleague.name} size={76} />
          <div>
            <h2>
              {colleague.name} <span className="muted">@{colleague.handle}</span>
            </h2>
            <p className="muted">
              {t(COLLEAGUE_ROLE[colleague.role])} ·{' '}
              {active ? t('cp.statusActive') : t('cp.statusDisabled')}
            </p>
          </div>
        </div>
        <p className="muted">
          {t('cp.fieldCreated')}: {formatDateTime(colleague.created_at, lang)}
        </p>
      </div>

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
              <dt>{t('cp.fieldStatus')}</dt>
              <dd>
                {active ? t('cp.statusActive') : t('cp.statusDisabled')}
              </dd>
              <dt>{t('cp.fieldCreated')}</dt>
              <dd>{formatDateTime(colleague.created_at, lang)}</dd>
            </dl>
            <p className="hint">{t('cp.modelNote')}</p>
            <h4>{t('cp.persona')}</h4>
            {colleague.revision ? (
              <pre className="spec-body">{colleague.revision.persona_text}</pre>
            ) : (
              <p className="muted">{t('cp.personaEmpty')}</p>
            )}
            {isAdmin && active ? (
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
          <p className="muted" role="status">
            {t('cp.newRevisionNote')}
          </p>
          <p className="muted" role="status">
            {t('cp.runNote')}
          </p>
          <section className="card">
            <h3>{t('cp.revisionCurrent')}</h3>
            {colleague.revision ? (
              <dl className="kv">
                <dt>{t('colleagues.revision')}</dt>
                <dd>v{colleague.revision.revision_number}</dd>
                <dt>{t('cp.revisionModel')}</dt>
                <dd>{modelLabel(colleague.revision.model_config_id)}</dd>
                <dt>{t('colleagues.temperature')}</dt>
                <dd>{temperatureOf(colleague.revision.temperature)}</dd>
                <dt>{t('colleagues.maxTokens')}</dt>
                <dd>{colleague.revision.max_tokens ?? '—'}</dd>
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
                  <FormField
                    label={t('cp.revisionModel')}
                    htmlFor="cp-revision-model"
                  >
                    <select
                      id="cp-revision-model"
                      value={revisionModel}
                      onChange={(event) =>
                        setRevisionModel(event.target.value)
                      }
                      required
                    >
                      {(configs ?? []).map((config) => (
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
                  <div className="form-actions">
                    <Button type="submit" variant="primary" pending={revisionSaving}>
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
                    <pre className="spec-body">{revision.persona_text}</pre>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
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
    </div>
  );
}
