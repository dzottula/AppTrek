import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { AppTrekApiClient } from '../../api/client';
import { describeApiError } from '../../api/errors';
import type { Participant, Project, StopState } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/ru';
import { useAppEvent } from '../../realtime/EventStreamProvider';
import { Button, Dialog, EmptyState } from '../../shared/ui';

type StopScope = 'installation' | 'project' | 'participant';

const SCOPE_TITLE: Record<StopScope, TranslationKey> = {
  installation: 'settings.stopInstallationTitle',
  project: 'settings.stopProjectTitle',
  participant: 'settings.stopParticipantTitle',
};

const SCOPE_TEXT: Record<StopScope, TranslationKey> = {
  installation: 'settings.stopScopeInstallation',
  project: 'settings.stopScopeProject',
  participant: 'settings.stopScopeParticipant',
};

/**
 * «Безопасность»: серверный stop/resume для инсталляции, проектов и
 * участников сохранён во всех scope (CR-16). Вместо трёх постоянно открытых
 * форм — состояния и списки остановленного, а остановка выполняется из
 * диалога с явным подтверждением scope и последствий. Stop блокирует новые
 * действия; внешние процессы могут продолжаться (SAFE-01). State follows
 * the server, including SSE updates.
 */
export function SecuritySection() {
  const { t, lang } = useI18n();
  const client: AppTrekApiClient = useApiClient();

  const [stopState, setStopState] = useState<StopState | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [participants, setParticipants] = useState<Participant[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  const [stopDialog, setStopDialog] = useState<StopScope | null>(null);
  const [stopTarget, setStopTarget] = useState('');
  const [stopReason, setStopReason] = useState('');
  const [stopError, setStopError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [state, loadedProjects, loadedParticipants] = await Promise.all([
        client.getStopState(),
        client.listProjects(),
        client.listParticipants().catch(() => []),
      ]);
      setStopState(state);
      setProjects(loadedProjects);
      setParticipants(loadedParticipants);
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useAppEvent(
    () => void load(),
    (event) => event.type === 'admin.stopped' || event.type === 'admin.resumed',
  );

  function openStop(scope: StopScope) {
    setStopDialog(scope);
    setStopReason('');
    setStopError(null);
    if (scope === 'project') {
      setStopTarget(
        projects.some((project) => project.id === stopTarget)
          ? stopTarget
          : (projects[0]?.id ?? ''),
      );
    } else if (scope === 'participant') {
      setStopTarget(
        (participants ?? []).some((participant) => participant.id === stopTarget)
          ? stopTarget
          : ((participants ?? [])[0]?.id ?? ''),
      );
    }
  }

  function closeStop() {
    setStopDialog(null);
    setStopReason('');
    setStopError(null);
  }

  async function confirmStop(event: FormEvent) {
    event.preventDefault();
    if (!stopDialog || !stopReason.trim()) {
      setStopError(t('settings.reasonRequired'));
      return;
    }
    const scope = stopDialog;
    const reason = stopReason.trim();
    setPending(scope);
    setStopError(null);
    try {
      if (scope === 'installation') {
        setStopState(await client.stop({ scope, reason }));
      } else {
        if (!stopTarget) {
          setStopError(t('settings.reasonRequired'));
          return;
        }
        setStopState(
          await client.stop({ scope, id: stopTarget, reason }),
        );
      }
      closeStop();
    } catch (err) {
      setStopError(describeApiError(err, t).message);
    } finally {
      setPending(null);
    }
  }

  async function resumeInstallation() {
    setPending('installation');
    setError(null);
    try {
      setStopState(await client.resume({ scope: 'installation' }));
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setPending(null);
    }
  }

  async function resume(scope: 'project' | 'participant', id: string) {
    setPending(`${scope}:${id}`);
    setError(null);
    try {
      setStopState(await client.resume({ scope, id }));
    } catch (err) {
      setError(describeApiError(err, t).message);
    } finally {
      setPending(null);
    }
  }

  if (loading) {
    return <EmptyState description={t('common.loading')} />;
  }

  const stopDisabled =
    pending !== null ||
    (stopDialog !== null &&
      (stopDialog === 'project' || stopDialog === 'participant') &&
      !stopTarget);

  return (
    <div className="stack">
      {error ? (
        <p className="notice" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card">
        <h3>{lang === 'ru' ? 'Управление остановкой' : 'Stop controls'}</h3><h4>{t('settings.installation')}</h4>
        <p className="muted">
          {stopState?.installation.stopped
            ? t('settings.stopped')
            : t('settings.running')}
          {stopState?.installation.reason
            ? ` — ${stopState.installation.reason}`
            : ''}
        </p>
        {stopState?.installation.stopped ? (
          <Button
            onClick={() => void resumeInstallation()}
            disabled={pending === 'installation'}
            data-testid="resume-installation"
          >
            {t('settings.resume')}
          </Button>
        ) : (
          <Button
            variant="danger"
            disabled={pending === 'installation'}
            onClick={() => openStop('installation')}
            data-testid="open-stop-installation"
          >
            {t('settings.stop')}
          </Button>
        )}
      </section>

      <section className="card">
        <h3>{t('settings.projects')}</h3>
        {projects.length === 0 ? (
          <p className="muted">{t('stop.noProjects')}</p>
        ) : (
          <Button
            variant="danger"
            disabled={pending !== null}
            onClick={() => openStop('project')}
            data-testid="open-stop-project"
          >
            {t('settings.stopProject')}
          </Button>
        )}
        {stopState && stopState.projects.length > 0 ? (
          <ul className="event-list">
            {stopState.projects.map((item) => (
              <li key={item.id} className="event-item">
                <div className="event-head">
                  <span>{item.slug}</span>
                  <span className="chip">{t('settings.stopped')}</span>
                </div>
                {item.reason ? <div className="muted">{item.reason}</div> : null}
                <Button
                  onClick={() => void resume('project', item.id)}
                  disabled={pending === `project:${item.id}`}
                  data-testid={`resume-project-${item.id}`}
                >
                  {t('settings.resume')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{t('stop.noStoppedProjects')}</p>
        )}
      </section>

      <section className="card">
        <h3>{t('settings.participants')}</h3>
        {participants === null || participants.length === 0 ? (
          <p className="muted">{t('team.noParticipants')}</p>
        ) : (
          <Button
            variant="danger"
            disabled={pending !== null}
            onClick={() => openStop('participant')}
            data-testid="open-stop-participant"
          >
            {t('settings.stopParticipant')}
          </Button>
        )}
        {stopState && stopState.participants.length > 0 ? (
          <ul className="event-list">
            {stopState.participants.map((item) => (
              <li key={item.id} className="event-item">
                <div className="event-head">
                  <span>@{item.handle}</span>
                  <span className="chip">{t('settings.stopped')}</span>
                </div>
                {item.reason ? <div className="muted">{item.reason}</div> : null}
                <Button
                  onClick={() => void resume('participant', item.id)}
                  disabled={pending === `participant:${item.id}`}
                  data-testid={`resume-participant-${item.id}`}
                >
                  {t('settings.resume')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{t('stop.noStoppedParticipants')}</p>
        )}
      </section>

      {/* Единый диалог остановки: явный scope, причина и последствия (CR-16).
          Аварийная остановка — один шаг подтверждения без лишних этапов. */}
      <Dialog
        open={stopDialog !== null}
        onClose={closeStop}
        title={stopDialog ? t(SCOPE_TITLE[stopDialog]) : ''}
      >
        {stopDialog ? (
          <form className="form" onSubmit={confirmStop}>
            <p className="muted">{t('settings.stopConsequences')}</p>
            <p className="hint">{t(SCOPE_TEXT[stopDialog])}</p>
            {stopDialog === 'project' ? (
              <label className="field">
                <span>{t('common.project')}</span>
                <select
                  value={stopTarget}
                  onChange={(event) => setStopTarget(event.target.value)}
                  aria-label={t('common.project')}
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {stopDialog === 'participant' ? (
              <label className="field">
                <span>{t('team.participant')}</span>
                <select
                  value={stopTarget}
                  onChange={(event) => setStopTarget(event.target.value)}
                  aria-label={t('team.participant')}
                >
                  {(participants ?? []).map((participant) => (
                    <option key={participant.id} value={participant.id}>
                      {participant.display_name} (@{participant.handle})
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="field">
              <span>{t('settings.reason')}</span>
              <input
                value={stopReason}
                onChange={(event) => setStopReason(event.target.value)}
                placeholder={t('settings.reasonPlaceholder')}
              />
            </label>
            {stopError ? (
              <p className="notice" role="alert">
                {stopError}
              </p>
            ) : null}
            <div className="form-actions">
              <Button
                type="submit"
                variant="danger"
                disabled={stopDisabled}
                pending={pending === stopDialog}
                data-testid={`stop-${stopDialog}`}
              >
                {t('settings.stopConfirm')}
              </Button>
              <Button onClick={closeStop}>{t('common.cancel')}</Button>
            </div>
          </form>
        ) : null}
      </Dialog>

      <p className="hint" role="status">
        {t('settings.stopNote')}
      </p>
    </div>
  );
}
