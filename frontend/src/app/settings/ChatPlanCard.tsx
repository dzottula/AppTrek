import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, chatPlanRequest, type ChatPlanStatus } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { useProjects } from '../ProjectsProvider';
import { useI18n } from '../../i18n';
import { explain } from '../../pages/logReasons';

interface Props {
  projectId?: string;
  name: string;
  lock: (value: boolean) => void;
  onSaved: () => Promise<void>;
}

export function ChatPlanFields(props: Props) {
  const { lang } = useI18n();
  const { session } = useAuth();
  const { projects } = useProjects();
  const [id, setId] = useState('');
  const owned = projects.filter(p => p.owner_participant_id === session?.participant.id && !p.archived);
  const project = props.projectId ? owned.find(p => p.id === props.projectId) : owned.find(p => p.id === id) ?? owned[0];
  return <div className="pm-field">
    <div className="log-tools">
      {project && !props.projectId && <select aria-label={lang === 'ru' ? 'Проект ChatGPT' : 'ChatGPT project'}
        value={project.id} onChange={e => setId(e.target.value)}>
        {owned.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
    </div>
    {project ? <Connection {...props} key={project.id} project={project.id} /> :
      <p className="muted">{lang === 'ru' ? 'Нужен собственный проект с участником @codex.' : 'Requires a project you own with @codex.'}</p>}
  </div>;
}

function Connection({project, projectId, lock, name, onSaved}: Props & {project: string}) {
  const ru = useI18n().lang === 'ru';
  const [status, setStatus] = useState<ChatPlanStatus>();
  const [linkedHere, setLinkedHere] = useState(false);
  const [consent, setConsent] = useState(false);
  const [waitingForBrowser, waitForBrowser] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState('');
  const [draft, setDraft] = useState('');
  const [names, setNames] = useState<Record<string,string>>({});
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    lock(Boolean(((projectId || linkedHere) && status?.connected) || draft || waitingForBrowser));
    return () => lock(false);
  }, [projectId, linkedHere, status?.connected, draft, waitingForBrowser, lock]);
  const cancel = useRef<() => void>(() => {});
  const alive = useRef(true);
  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.operation_id) setOperation(e.operation_id);
    setError(e instanceof ApiError ? e.reason_code : 'network_error');
  }, []);
  const refresh = useCallback(async () => {
    const next = await chatPlanRequest<ChatPlanStatus>(project, 'status');
    setStatus(next);
  }, [project]);
  useEffect(() => {
    alive.current = true;
    void refresh().catch(fail);
    return () => { alive.current = false; cancel.current(); };
  }, [refresh, fail]);

  async function perform(task: () => Promise<void>) {
    setBusy(true); setError('');
    try { await task(); } catch (e) { fail(e); } finally { setBusy(false); }
  }
  async function discover(id: string) {
    const result = await chatPlanRequest<{models: string[]; names: Record<string,string>}>(project, 'models', undefined, id);
    setModels(result.models); setNames(result.names);
    setModel('');
  }
  async function discard(operation_id: string) {
    const result = await chatPlanRequest<{revocation_pending:boolean}>(project, 'cancel', {operation_id});
    setDraft(''); setModels([]); setModel('');
    if (result.revocation_pending) setError('revocation_pending');
  }
  function login() {
    if (status?.helper) {
      const controller = new AbortController();
      cancel.current = () => controller.abort();
      const timer = window.setTimeout(() => controller.abort(), 300000);
      const link = document.createElement('a');
      link.href = '/AppTrek-SignIn.exe';
      link.download = 'AppTrek-SignIn.exe';
      link.click();
      waitForBrowser(true);
      void perform(async () => {
        try {
          const pair = await chatPlanRequest<{ticket:string;operation_id:string}>(project, 'start', {consent:true});
          setOperation(pair.operation_id);
          while (!controller.signal.aborted) {
            try {
              const reply = await fetch('http://127.0.0.1:18089/pair', {
                method:'POST', body:JSON.stringify(pair), signal:controller.signal, redirect:'error',
                credentials:'omit', referrerPolicy:'no-referrer', headers:{'Content-Type':'application/json'}
              });
              if (reply.ok && await reply.text() === 'paired') break;
            } catch { /* Wait for the user to start the signed-in site's helper. */ }
            await new Promise(resolve => setTimeout(resolve, 1500));
          }
          while (!controller.signal.aborted) {
            const result = await chatPlanRequest<ChatPlanStatus & {ready?:boolean}>(project, 'status', {operation_id:pair.operation_id});
            if (controller.signal.aborted) break;
            if (result.ready) {
              setDraft(pair.operation_id);
              await discover(pair.operation_id);
              return;
            }
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
          await discard(pair.operation_id);
        } finally {
          window.clearTimeout(timer);
          waitForBrowser(false);
        }
      });
      return;
    }
    const popup = window.open('about:blank', '_blank', 'popup,width=600,height=760');
    if (!popup) { setError('popup_blocked'); return; }
    setOperation(''); setModels([]); setDraft(''); setError(''); setBusy(true);
    let waiting = true; waitForBrowser(true);
    const stop = () => {
      waiting = false; waitForBrowser(false);
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      popup.close();
    };
    const timer = window.setTimeout(() => {
      stop(); setBusy(false); setError('callback_timeout');
    }, 300000);
    cancel.current = () => { stop(); setBusy(false); };
    function receive(event: MessageEvent) {
      if (!waiting || event.source !== popup || event.origin !== location.origin ||
          event.data?.type !== 'apptrek-chatgpt' || !event.data.payload?.state) return;
      stop();
      void perform(async () => {
        const result = await chatPlanRequest<{operation_id: string}>(project, 'finish', event.data.payload);
        if (!alive.current) return;
        setDraft(result.operation_id);
        await discover(result.operation_id);
      });
    }
    void chatPlanRequest<{url: string; operation_id: string}>(project, 'start', {consent: true})
      .then(result => {
        if (!waiting) return;
        const url = new URL(result.url);
        if (url.origin !== 'https://auth.openai.com') throw new Error();
        setOperation(result.operation_id);
        window.addEventListener('message', receive);
        popup.location.replace(url.href);
      }).catch(e => { stop(); fail(e); setBusy(false); });
  }
  if (status?.provider_id && !projectId && !linkedHere && !draft) {
    return <p className="muted">{ru ? 'Для этого проекта откройте существующее подключение ChatGPT.' : 'Open the existing ChatGPT connection for this project.'}</p>;
  }
  const reason = error || status?.reason || (!status?.participant_id && status ? 'codex_missing' : '');
  return <>
    <p>{status?.connected ? (ru ? 'Подключено' : 'Connected') + ' · @codex · ' + status.model :
      status?.model ? (ru ? 'Требуется повторный вход' : 'Sign in again') :
      (ru ? 'Не подключено' : 'Disconnected')}</p>
    {reason && <p role="alert" className="log-error">{explain(reason, ru)} · {reason}</p>}
    {reason === 'codex_missing' && <Link className="link" to={'/projects/'+project+'/team'}>{ru?'Команда проекта':'Project team'}</Link>}
    {reason && !status && <button disabled={busy} onClick={() => perform(refresh)}>{ru?'Проверить ещё раз':'Check again'}</button>}
    {status?.enabled && status.participant_id && <label>
      <input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />
      {ru ? ' Сервер под моим контролем. Разрешаю хранить зашифрованные токены, проверить модель и обрабатывать мои обращения к @codex в фоне с передачей контекста в OpenAI и расходом лимита ChatGPT.' :
      ' I control this server and consent to encrypted token storage, a test request and background processing of my @codex requests and context by OpenAI using my ChatGPT plan.'}
    </label>}
    <div className="log-tools">
      {status?.enabled && status.participant_id && !draft && !busy &&
        <button type="button" data-oai-siwc-button="" disabled={!consent} onClick={login}
          style={{display:'inline-flex', alignItems:'center', gap:8, padding:'10px 16px', borderRadius:24, background:'#111', color:'white'}}>
          {ru ? 'Войти через ChatGPT' : 'Sign in with ChatGPT'}
        </button>}
      {waitingForBrowser && status?.helper && <span>{ru ? 'Запустите AppTrek-SignIn.exe и разрешите браузеру подключение к этому компьютеру.' : 'Run AppTrek-SignIn.exe and allow browser access to this computer.'}</span>}
      {busy && <span role="status">{ru ? 'Ожидание ответа…' : 'Waiting…'}</span>}
      {waitingForBrowser && <button onClick={() => cancel.current()}>{ru ? 'Отменить' : 'Cancel'}</button>}
      {draft && <>
        <button disabled={busy} onClick={() => perform(() => discard(draft))}>{ru?'Вернуться к входу':'Back to sign-in'}</button>
        <button disabled={busy} onClick={() => perform(() => discover(draft))}>{ru ? 'Обновить модели' : 'Refresh models'}</button>
        <input aria-label={ru ? 'Модель ChatGPT' : 'ChatGPT model'} list="siwc-models" placeholder="Model ID"
          value={model} onChange={e => setModel(e.target.value)} />
        <datalist id="siwc-models">{models.map(m => <option key={m} value={m}>{names[m] ?? m}</option>)}</datalist>
        <button disabled={!model || busy || !consent} onClick={() => perform(async () => {
          await chatPlanRequest(project, 'select', {operation_id: draft, model_id: model, name,
            revision: status?.revision, participant_id: status?.participant_id, consent: true});
          setLinkedHere(true); await refresh(); await onSaved(); setDraft(''); setConsent(false);
        })}>{ru ? 'Проверить и назначить @codex' : 'Test and assign to @codex'}</button>
      </>}
      {(status?.connected || draft) && <button disabled={busy} onClick={() => perform(async () => {
        const result = await chatPlanRequest<{revocation_pending?:boolean}>(project, 'disconnect');
        setLinkedHere(false); setDraft(''); setConsent(false); await refresh(); await onSaved();
        if (result.revocation_pending) setError('revocation_pending');
      })}>{ru ? 'Отключить в AppTrek' : 'Disconnect in AppTrek'}</button>}
      {status?.connected && <Link className="link" to={'/projects/'+project+'/discussions'}>{ru ? 'К обсуждениям' : 'Discussions'}</Link>}
      <Link className="link" to={'/logs?tab=auth&project='+project+(operation ? '&operation='+operation : '')}>{ru ? 'Диагностика входа' : 'Login diagnostics'}</Link>
    </div>
    <small className="muted">{ru ? 'Токены хранятся на вашем сервере в зашифрованном виде. Доступ можно отозвать в настройках ChatGPT.' :
      'Credentials are encrypted on your server. Revoke access in ChatGPT settings.'}</small>
  </>;
}
