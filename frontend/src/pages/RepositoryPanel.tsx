import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import type {
  RepositoryBinding,
  RepositoryTestResult,
} from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';

function isProjectAdmin(
  memberships: { scope_kind: string; scope_id: string | null; role: string }[],
  projectId: string,
) {
  return memberships.some(
    (membership) =>
      (membership.scope_kind === 'instance' && membership.role === 'admin') ||
      (membership.scope_kind === 'project' &&
        membership.scope_id === projectId &&
        (membership.role === 'owner' || membership.role === 'admin')),
  );
}

export function RepositoryPanel({ projectId }: { projectId: string }) {
  return <RepositoryEditor key={projectId} projectId={projectId} />;
}

function RepositoryEditor({ projectId }: { projectId: string }) {
  const [replace, setReplace] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const admin = isProjectAdmin(session?.memberships ?? [], projectId);

  const [binding, setBinding] = useState<RepositoryBinding | null>(null);
  const [owner, setOwner] = useState('');
  const [name, setName] = useState('');
  const [baseBranch, setBaseBranch] = useState('main');
  const [token, setToken] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<RepositoryTestResult | null>(
    null,
  );

  const applyBinding = useCallback((value: RepositoryBinding | null) => {
    setBinding(value);
    setLoaded(true);
    setReplace(false);
    setToken('');
    if (value) {
      setOwner(value.owner);
      setName(value.name);
      setBaseBranch(value.base_branch);
      setApiBaseUrl(value.api_base_url);
      setEnabled(value.is_enabled);
    }
  }, []);

  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    // Ответ по прежнему проекту не применяется при смене проекта (CR-03).
    const seq = (loadSeq.current += 1);
    setError(null);
    try {
      const binding = await client.getRepository(projectId);
      if (seq !== loadSeq.current) {
        return;
      }
      applyBinding(binding);
    } catch (err) {
      if (seq !== loadSeq.current) {
        return;
      }
      setError(describeApiError(err, t).message);
    }
  }, [applyBinding, client, projectId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSave(event: FormEvent) {
    event.preventDefault();
    const targetId = projectId;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const updated = await client.putRepository(targetId, {
        owner: owner.trim(),
        name: name.trim(),
        base_branch: baseBranch.trim() || 'main',
        token: (!binding || replace) && token.trim() ? token.trim() : null,
        ...(binding && replace && token.trim() ? { replace_token: true } : {}),
        api_base_url: apiBaseUrl.trim() || null,
        is_enabled: enabled,
      });
      if (projectId !== targetId) {
        return;
      }
      applyBinding(updated);
      setToken('');
      setSaved(true);
    } catch (err) {
      if (projectId !== targetId) {
        return;
      }
      setError(describeApiError(err, t).message);
    } finally {
      if (projectId === targetId) {
        setSaving(false);
      }
    }
  }

  async function onTest() {
    const targetId = projectId;
    setTesting(true);
    setError(null);
    try {
      const result = await client.testRepository(targetId);
      if (projectId !== targetId) {
        return;
      }
      setTestResult(result);
    } catch (err) {
      if (projectId !== targetId) {
        return;
      }
      setError(
        err instanceof ApiError
          ? err.message
          : describeApiError(err, t).message,
      );
    } finally {
      if (projectId === targetId) {
        setTesting(false);
      }
    }
  }

  return (
    <section className="card">
      <h3>{t('repository.title')}</h3>
      <p className="muted">{t('repository.subtitle')}</p>
      <ErrorBanner message={error} />
      {saved ? (
        <div className="notice">{t('repository.saved')}</div>
      ) : null}

      {!admin ? (
        <details className="integration-details" open>
          <summary>
            {binding ? t('repository.configured') : t('repository.notConfigured')}
          </summary>
          {binding ? (
            <dl className="meta-grid">
              <div>
                <dt>{t('repository.owner')}</dt>
                <dd>
                  {binding.owner}/{binding.name}
                </dd>
              </div>
              <div>
                <dt>{t('repository.baseBranch')}</dt>
                <dd>{binding.base_branch}</dd>
              </div>
            </dl>
          ) : (
            <p className="muted">{t('repository.notConfigured')}</p>
          )}
        </details>
      ) : (
        <details className="integration-details">
          <summary>
            {binding ? t('repository.configured') : t('repository.notConfigured')}
          </summary>
          <p className="hint">{t('repository.summaryHint')}</p>
          <form className="form" onSubmit={onSave}>
            <div className="field-row">
              <label className="field">
                <span>{t('repository.owner')}</span>
                <input
                  value={owner}
                  onChange={(event) => setOwner(event.target.value)}
                  maxLength={255}
                  required
                />
              </label>
              <label className="field">
                <span>{t('repository.name')}</span>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={255}
                  required
                />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>{t('repository.baseBranch')}</span>
                <input
                  value={baseBranch}
                  onChange={(event) => setBaseBranch(event.target.value)}
                  maxLength={255}
                />
              </label>
              <label className="field">
                <span>{t('repository.apiBaseUrl')}</span>
                <input
                  value={apiBaseUrl}
                  onChange={(event) => setApiBaseUrl(event.target.value)}
                  placeholder="https://api.github.com"
                  maxLength={500}
                />
              </label>
            </div>
            {binding && (
              <button type="button" className="btn btn-secondary" disabled={saving}
                onClick={() => { setToken(''); setReplace(!replace); }}>
                {t(replace ? 'repository.cancelReplace' : 'repository.replace')}
              </button>
            )}
            {loaded && (!binding || replace) && <label className="field">
              <span>{t('repository.token')}</span>
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                autoComplete="new-password"
              />
              {binding && <span className="muted">{t('repository.tokenHint')}</span>}
            </label>}
            <label className="checkbox">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span>{t('repository.enabled')}</span>
            </label>
            <div className="field-row">
              <button type="submit" className="button primary" disabled={saving}>
                {saving ? t('common.saving') : t('repository.save')}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => void onTest()}
                disabled={testing || !binding}
              >
                {testing ? t('common.saving') : t('repository.test')}
              </button>
            </div>
          </form>
          {testResult ? (
            <p className={testResult.ok ? 'muted' : 'notice'}>
              {testResult.ok
                ? `${t('repository.testOk')} · ${testResult.branch} @ ${testResult.sha ?? '—'}`
                : `${t('repository.testFailed')} · ${testResult.error_code ?? '—'}`}
            </p>
          ) : null}
        </details>
      )}
    </section>
  );
}
