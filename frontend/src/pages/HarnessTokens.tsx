import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { describeApiError } from '../api/errors';
import type { HarnessScope, ProjectToken, TokenOptions } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';

const HARNESS_SCOPES: HarnessScope[] = [
  'assignment:read',
  'assignment:claim',
  'submission:write',
  'blocker:write',
  'review:request',
  'coordination:read',
  'lead:manage',
];

const SCOPE_LABEL: Record<string, TranslationKey> = {
  'assignment:read': 'tokens.scope.assignmentRead',
  'assignment:claim': 'tokens.scope.assignmentClaim',
  'submission:write': 'tokens.scope.submissionWrite',
  'blocker:write': 'tokens.scope.blockerWrite',
  'review:request': 'tokens.scope.reviewRequest',
  'coordination:read': 'tokens.scope.coordination',
  'lead:manage': 'tokens.scope.lead',
};

const MAX_TOKEN_DAYS = 30;
const DEFAULT_TOKEN_DAYS = 30;
const MAX_NAME_LENGTH = 120;

type TokenStatus = 'active' | 'revoked' | 'expired';

const STATUS_LABEL: Record<TokenStatus, TranslationKey> = {
  active: 'tokens.status.active',
  revoked: 'tokens.status.revoked',
  expired: 'tokens.status.expired',
};

function tokenStatus(token: ProjectToken, now: number): TokenStatus {
  if (token.revoked_at) {
    return 'revoked';
  }
  if (token.expires_at && Date.parse(token.expires_at) <= now) {
    return 'expired';
  }
  return 'active';
}

function formatWhen(value: string | null): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function isProjectAdmin(
  memberships: { scope_kind: string; scope_id: string | null; role: string }[],
  projectId: string,
) {
  return memberships.some(
    (membership) =>
      membership.scope_kind === 'project' &&
      membership.scope_id === projectId &&
      (membership.role === 'owner' || membership.role === 'admin'),
  );
}

export function HarnessTokens({ projectId }: { projectId: string }) {
  return <ProjectTokens key={projectId} projectId={projectId} />;
}

function ProjectTokens({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const admin = isProjectAdmin(session?.memberships ?? [], projectId);
  const owner = session?.memberships.some(m => m.scope_kind === 'project'
    && m.scope_id === projectId && m.role === 'owner');
  const ru=useI18n().lang==='ru';
  const [template,setTemplate]=useState('custom');
  const templates:Record<string,[string,HarnessScope[]]>={
    custom:[ru?'Свой набор':'Custom',[]],
    worker:[ru?'Исполнитель':'Executor',['assignment:read','assignment:claim','submission:write','blocker:write','review:request']],
    review:[ru?'Проверяющий · чтение':'Reviewer · read only',['assignment:read']],
    coordination:[ru?'Координатор':'Coordinator',['coordination:read']],
    lead:[ru?'Руководитель проекта':'Project lead',['lead:manage']],
  };
  const hints=ru?['Просматривать задания','Брать задание в работу','Передавать результат','Сообщать о препятствиях','Передавать на проверку','Читать только сводку','Создавать, планировать и запускать задачи']:
    ['View assignments','Claim work','Submit results','Report a blocker','Ask for review','Read summary only','Create, plan and start tasks'];
  const titleId = useId();
  const scopesLabelId = useId();
  const rawRef = useRef<HTMLElement>(null);
  const requestSeq = useRef(0);

  const [tokens, setTokens] = useState<ProjectToken[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [options, setOptions] = useState<TokenOptions | null>(null);
  const [optionsError, setOptionsError] = useState(false);
  const [assignment, setAssignment] = useState('');
  const [pinSource, setPinSource] = useState(false);
  const [grants, setGrants] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<HarnessScope[]>([]);
  const [days, setDays] = useState(String(DEFAULT_TOKEN_DAYS));
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [revealed, setRevealed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const load = useCallback(async () => {
    const seq = (requestSeq.current += 1);
    if (!admin) {
      setTokens(null);
      return;
    }
    setLoadError(null);
    try {
      const loaded = await client.listProjectTokens(projectId);
      if (seq !== requestSeq.current) {
        return;
      }
      setTokens(loaded);
    } catch (err) {
      if (seq !== requestSeq.current) {
        return;
      }
      setTokens([]);
      setLoadError(describeApiError(err, t).message);
    }
  }, [admin, client, projectId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!admin) return;
    let active = true;
    client.tokenOptions(projectId).then(
      (value) => { if (active) setOptions(value); },
      () => { if (active) setOptionsError(true); },
    );
    return () => { active = false; };
  }, [admin, client, projectId]);

  function refresh() {
    setRevealed(null);
    setConfirmId(null);
    void load();
  }

  async function onIssue(event: FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    const parsedDays = Number(days);
    let problem: TranslationKey | null = null;
    if (!trimmedName) {
      problem = 'tokens.nameRequired';
    } else if (scopes.length === 0) {
      problem = 'tokens.scopesRequired';
    } else if (
      !Number.isInteger(parsedDays) ||
      parsedDays < 1 ||
      parsedDays > MAX_TOKEN_DAYS
    ) {
      problem = 'tokens.daysInvalid';
    }
    setFormError(problem ? t(problem) : null);
    if (problem) {
      return;
    }
    setCreating(true);
    setCopied(false);
    setCopyFailed(false);
    try {
      const created = await client.createProjectToken(projectId, {
        name: trimmedName,
        scopes,
        expires_in_days: parsedDays,
        ...(assignment ? { assignment_id: assignment } : {}),
        ...(assignment && scopes.includes('assignment:read') && pinSource && options?.repository
          ? { repository_fingerprint: options.repository.fingerprint } : {}),
        ...(assignment && scopes.includes('assignment:read') && grants.length
          ? { document_revision_ids: grants } : {}),
      });
      setTokens((current) => [
        created.token,
        ...(current ?? []).filter((item) => item.id !== created.token.id),
      ]);
      setName('');
      setScopes([]); setTemplate('custom');
      setAssignment('');
      setPinSource(false);
      setGrants([]);
      setDays(String(DEFAULT_TOKEN_DAYS));
      setRevealed(created.raw_token ?? null);
    } catch (err) {
      setFormError(describeApiError(err, t).message);
    } finally {
      setCreating(false);
    }
  }

  async function onRevoke(token: ProjectToken) {
    setConfirmId(null);
    setRevokingId(token.id);
    setActionError(null);
    try {
      const updated = await client.revokeProjectToken(projectId, token.id);
      setTokens((current) =>
        (current ?? []).map((item) =>
          item.id === updated.id ? updated : item,
        ),
      );
    } catch (err) {
      setActionError(describeApiError(err, t).message);
    } finally {
      setRevokingId(null);
    }
  }

  function selectRaw() {
    const node = rawRef.current;
    const selection = window.getSelection();
    if (!node || !selection) {
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  async function onCopy() {
    if (revealed === null) {
      return;
    }
    setCopied(false);
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(revealed);
      setCopied(true);
    } catch {
      selectRaw();
      setCopyFailed(true);
    }
  }

  // Сырое значение токена показывается только однократно при выдаче (CR-15).
  const activeCount = (tokens ?? []).filter(
    (token) => tokenStatus(token, Date.now()) === 'active',
  ).length;
  const summaryText =
    tokens === null
      ? t('tokens.loading')
      : t('tokens.summaryActive').replace('{count}', String(activeCount));

  const adminContent = (
    <>
      <ErrorBanner message={actionError} />

      {revealed !== null ? (
        <div className="notice token-reveal" role="status">
          <strong>{t('tokens.revealTitle')}</strong>
          <code className="spec-body" ref={rawRef}>
            {revealed}
          </code>
          <span className="muted">{t('tokens.revealHint')}</span>
          {copyFailed ? (
            <span className="hint">{t('tokens.copyFailed')}</span>
          ) : null}
          <div className="form-actions">
            <button
              type="button"
              className="button primary"
              onClick={() => void onCopy()}
            >
              {copied ? t('tokens.copied') : t('tokens.copy')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => setRevealed(null)}
            >
              {t('common.close')}
            </button>
          </div>
        </div>
      ) : null}

      <div className="row-head">
        <h4>{t('tokens.list')}</h4>
        <button type="button" className="button" onClick={refresh}>
          {t('common.refresh')}
        </button>
      </div>
      {loadError ? (
        <>
          <ErrorBanner message={loadError} />
          <button type="button" className="button" onClick={refresh}>
            {t('common.retry')}
          </button>
        </>
      ) : tokens === null ? (
        <div className="empty">{t('tokens.loading')}</div>
      ) : tokens.length === 0 ? (
        <div className="empty">{t('tokens.empty')}</div>
      ) : (
        <div className="stack">
          {(['active','history'] as const).map(group=>{
            const entries=tokens.filter(token=>(tokenStatus(token,Date.now())==='active')===(group==='active'));
            if(!entries.length)return null;
            const table=<div className="token-table-wrap">
          <table className="token-table">
            <thead>
              <tr>
                <th>{t('tokens.colName')}</th>
                <th>{t('tokens.scopes')}</th>
                <th>{t('tokens.colExpires')}</th>
                <th>{t('tokens.colLastUsed')}</th>
                <th>{t('tokens.colStatus')}</th>
                <th>{t('tokens.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((token) => {
                const status = tokenStatus(token, Date.now());
                const busy = revokingId !== null;
                return (
                  <tr key={token.id}>
                    <td>
                      {token.name}
                      {token.repository_snapshot && (
                        <div className="hint" title={token.repository_snapshot.base_sha}>
                          {token.repository_snapshot.owner}/{token.repository_snapshot.name}
                          {' · '}{token.repository_snapshot.base_sha.slice(0, 12)}
                        </div>
                      )}
                      {token.assignment_id && (
                        <div className="hint">
                          {t('tokens.assignment')} · {token.assignment_id.slice(0, 8)}
                          {' · '}{t('tokens.documents')} ({token.document_revision_ids?.length ?? 0})
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="chips">
                        {token.scopes.map((scope) => (
                          <span key={scope} className="chip">
                            {SCOPE_LABEL[scope]
                              ? t(SCOPE_LABEL[scope])
                              : scope}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>{formatWhen(token.expires_at)}</td>
                    <td>
                      {token.last_used_at
                        ? formatWhen(token.last_used_at)
                        : t('tokens.lastUsedNever')}
                    </td>
                    <td>
                      <span className={`chip token-status-${status}`}>
                        {t(STATUS_LABEL[status])}
                      </span>
                    </td>
                    <td>
                      {status !== 'active' ? null : confirmId === token.id ? (
                        <>
                          <span className="hint">
                            {t('tokens.revokeConfirm').replace(
                              '{name}',
                              token.name,
                            )}
                          </span>
                          <div className="form-actions">
                            <button
                              type="button"
                              className="button"
                              disabled={busy}
                              onClick={() => void onRevoke(token)}
                            >
                              {revokingId === token.id
                                ? t('tokens.revoking')
                                : t('tokens.revokeConfirmYes')}
                            </button>
                            <button
                              type="button"
                              className="button"
                              disabled={busy}
                              onClick={() => setConfirmId(null)}
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="button"
                          disabled={busy}
                          onClick={() => setConfirmId(token.id)}
                        >
                          {t('tokens.revoke')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>;
            return group==='active'?<div key={group}>{table}</div>:<details key={group}>
              <summary>{ru?'История токенов':'Token history'} ({entries.length})</summary>{table}</details>;
          })}
        </div>
      )}

      <details className="integration-details">
      <summary className="button">{t('tokens.issueTitle')}</summary>
      <form className="form" onSubmit={onIssue} noValidate>
        <ErrorBanner message={formError} />
        <label className="field">
          <span>{t('tokens.name')}</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={MAX_NAME_LENGTH}
          />
        </label>
        <label className="field">
          <span>{ru?'Шаблон прав':'Permission template'}</span>
          <select value={template} disabled={creating} onChange={e=>{
            const key=e.target.value;
            setTemplate(key);setScopes(templates[key][1]);setAssignment('');setGrants([]);setPinSource(false);
          }}>
            {Object.entries(templates).filter(([key])=>owner || key!=='lead').map(([key,[label]])=>
              <option value={key} key={key}>{label}</option>)}
          </select>
        </label>
        <label className="field">
          <span>{t('tokens.assignment')}</span>
          <select
            value={assignment}
            onChange={(event) => {
              setAssignment(event.target.value);
              setPinSource(false);
              setGrants([]);
            }}
            disabled={creating || !options || scopes.includes('coordination:read') || scopes.includes('lead:manage')}
          >
            <option value="">{t('tokens.projectWide')}</option>
            {options?.assignments.map((item) => (
              <option value={item.id} key={item.id}>#{item.number} · {item.title}</option>
            ))}
          </select>
        </label>
        {optionsError && <p role="alert">{t('tokens.optionsError')}</p>}
        {assignment && scopes.includes('assignment:read') && (
          <fieldset className="field">
            <legend>{t('tokens.documents')}</legend>
            {options?.repository && (
              <label className="field checkbox-field">
                <input type="checkbox" checked={pinSource} disabled={creating}
                  onChange={(e) => setPinSource(e.target.checked)} />
                <span>{t('tokens.pin')} · {options.repository.owner}/{options.repository.name}
                  {' · '}{options.repository.base_branch}</span>
              </label>
            )}
            <p className="hint">{t('tokens.documentsHint')}</p>
            {options?.documents.map((doc) => (
              <label className="field checkbox-field" key={doc.id}>
                <input type="checkbox" checked={grants.includes(doc.id)}
                  disabled={creating || (grants.length >= 16 && !grants.includes(doc.id))}
                  onChange={() => setGrants((ids) => ids.includes(doc.id)
                    ? ids.filter((id) => id !== doc.id) : [...ids, doc.id])}
                />
                <span title={doc.sha256}>{doc.key} · v{doc.number} · {doc.sha256.slice(0, 10)}</span>
              </label>
            ))}
          </fieldset>
        )}
        <div role="group" aria-labelledby={scopesLabelId}>
          <span id={scopesLabelId} className="hint">
            {t('tokens.scopes')}
          </span>
          <div className="stack">
            {HARNESS_SCOPES.filter(scope => scope !== 'lead:manage' || owner).map((scope) => (
              <label key={scope} className="field checkbox-field">
                <input
                  type="checkbox"
                  aria-label={t(SCOPE_LABEL[scope])}
                  onClick={()=>setTemplate('custom')}
                  checked={scopes.includes(scope)}
                  disabled={scope === 'coordination:read' || scope === 'lead:manage'
                    ? Boolean(assignment || scopes.some(s => s !== scope))
                    : scopes.includes('coordination:read') || scopes.includes('lead:manage')}
                  onChange={(event) =>
                    setScopes((current) =>
                      event.target.checked
                        ? [...current, scope]
                        : current.filter((item) => item !== scope),
                    )
                  }
                />
                <span>{t(SCOPE_LABEL[scope])}</span>
                <small className="muted">{hints[HARNESS_SCOPES.indexOf(scope)]}</small>
              </label>
            ))}
          </div>
          {scopes.includes('lead:manage') && <p role="note">{t('tokens.leadNotice')}</p>}
        </div>
        <label className="field">
          <span>{t('tokens.days')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_TOKEN_DAYS}
            step={1}
            value={days}
            onChange={(event) => setDays(event.target.value)}
          />
        </label>
        <div className="card" aria-live="polite">
          <strong>{ru?'Итоговый доступ':'Effective access'}</strong>
          <p>{scopes.map(s=>t(SCOPE_LABEL[s])).join(' · ') || '—'}</p>
          {!scopes.includes('lead:manage') && !scopes.includes('coordination:read') && <>
            <p>{assignment?options?.assignments.find(a=>a.id===assignment)?.title:t('tokens.projectWide')}</p>
            <p>{t('tokens.documents')} · {assignment && scopes.includes('assignment:read')?grants.length:0}</p>
          </>}
        </div>
        <div className="form-actions">
          <button
            type="submit"
            className="button primary"
            disabled={creating || !options}
          >
            {creating ? t('tokens.issuing') : t('tokens.issue')}
          </button>
        </div>
      </form></details>
    </>
  );

  return (
    <section className="card" aria-labelledby={titleId}>
      <h3 id={titleId}>{t('tokens.title')}</h3>
      <p className="muted">{t('tokens.subtitle')}</p>

      {!admin ? (
        <p className="hint">{t('tokens.adminOnly')}</p>
      ) : (
        <details className="integration-details">
          <summary>{summaryText}</summary>
          <p className="hint">{t('tokens.summaryHint')}</p>
          {adminContent}
        </details>
      )}
    </section>
  );
}
