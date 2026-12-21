import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, exportLogs, loadLogs, type LogItem } from '../api/client';
import { useProjects } from '../app/ProjectsProvider';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { explain } from './logReasons';
import './logs.css';

const labels: Record<string, string> = {
  source:'Источник', stage:'Этап', code:'Код', request:'ID запроса', models:'Модели', auth:'Авторизация', system:'Система', audit:'Аудит', events:'События',
  first_fragment:'Первый фрагмент', callback:'Возврат в браузер', budget:'Проверка бюджета',
  provider_test:'Проверка подключения', turn:'Обращение', worker:'Приём worker', context_ready:'Контекст готов',
  dispatch:'Начало вызова', provider_result:'Результат провайдера', chat:'Модель', start:'Начало входа',
  finish:'Возврат OAuth', select:'Выбор модели', disconnect:'Отключение', worker_started:'Запуск worker',
  ok:'Успешно', completed:'Завершено', queued:'В очереди', running:'В работе', error:'Ошибка',
  failed:'Сбой', blocked:'Заблокировано', timeout:'Таймаут', allow:'Разрешено', deny:'Отказ',
  model:'Модель', actual:'Фактическая модель', ms:'Время, мс', input:'Входные токены', output:'Выходные токены',
  cost:'Стоимость', unknown:'Стоимость неизвестна', currency:'Валюта', response:'Ответ', message:'Сообщение',
  provider:'Провайдер', discussion:'Обсуждение', run:'Запуск', actor:'Участник', task:'Задача', http:'HTTP',
  revision:'Ревизия', colleague:'Коллега', target:'Объект', reason:'Причина', steps:'Шагов',
};
const failed = (row: LogItem) => ['error','timeout','failed','blocked','deny'].includes(row.outcome);
const tabs = ['models','auth','system','audit','events'];
export function Logs() {
  const [params, set] = useSearchParams();
  const { projects } = useProjects();
  const { session } = useAuth();
  const { lang, t } = useI18n();
  const ru = lang === 'ru';
  const label = (v: string) => ru ? labels[v] ?? v : v.split('_').join(' ');
  const admin = session?.memberships.some(m => m.scope_kind === 'instance' && m.role === 'admin');
  const [rows, setRows] = useState<LogItem[]>([]);
  const [selected, select] = useState('');
  const [cursor, more] = useState<string|null>(null);
  const [paused, pause] = useState(false);
  const [error, fail] = useState('');
  const [fresh, setFresh] = useState(0);
  const seen = useRef<string[]>([]);
  const [notice, notify] = useState('');
  const [loading, pending] = useState(true);
  const [search, find] = useState('');
  const [field, choose] = useState('query');
  const [tick, reload] = useState(0);
  const tab = params.get('tab') || 'models';
  const operation = params.get('operation');
  const key = params.toString();
  const [range, setRange] = useState({start:'', end:''});
  const filter = new URLSearchParams(key);
  const badId = ['task','colleague','provider'].includes(field) && search !== '' &&
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(search.trim());
  if (search.trim()) filter.set(field, search.trim());
  if (range.start) filter.set('start', new Date(range.start).toISOString());
  if (range.end) filter.set('end', new Date(range.end).toISOString());
  const query = filter.toString();
  const active = rows.find(v => v.id === selected) ??
    (operation ? rows.find(failed) ?? rows[0] : undefined);
  const update = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    next.delete('cursor');
    if (v) next.set(k,v); else next.delete(k);
    set(next);
  };
  useEffect(() => {
    if (badId) {
      setRows([]); more(null); pending(false);
      fail(ru?'Введите полный UUID':'Enter a full UUID');
      return;
    }
    let alive = true;
    let fetching = false;
    async function read() {
      if (fetching || document.hidden) return;
      fetching = true;
      try {
        const data = await loadLogs(new URLSearchParams(query));
        if (alive) {
          const ids = data.items.map(item => item.id);
          const newcomers = ids.filter(id => !seen.current.includes(id)).length;
          if (seen.current.length && newcomers && !operation && window.scrollY > 80) {
            setFresh(newcomers);
            // Do not keep records which may no longer be accessible.
            setRows(previous => previous.filter(row => ids.includes(row.id)));
          } else {
            setFresh(0);
            seen.current = ids;
            setRows(data.items);
            more(data.cursor);
          }
          fail('');
        }
      } catch (e) {
        if (alive) {
          setRows([]); more(null);
          fail(e instanceof ApiError && e.status === 403 ? (ru ? 'Доступ запрещён' : 'Access denied') :
            (ru ? 'Не удалось получить журнал' : 'Unable to load logs'));
        }
      } finally { fetching = false; if (alive) pending(false); }
    }
    pending(true); seen.current = []; setFresh(0); setRows([]); more(null); notify('');
    const initial = setTimeout(read, 200);
    const interval = paused ? undefined : setInterval(read, 7000);
    document.addEventListener('visibilitychange', read);
    return () => { alive = false; clearTimeout(initial); clearInterval(interval); document.removeEventListener('visibilitychange',read); };
  }, [query, paused, tick, ru, badId]);
  const reset = (v: string) => { select(''); find(''); choose('query'); setRange({start:'',end:''}); set({tab:v}); };
  async function download(format: 'csv'|'json') {
    try {
      const result = await exportLogs(filter, format);
      notify((ru ? 'Сохранено строк: ' : 'Rows saved: ') + result.count +
        (result.truncated ? (ru ? ' · выборка ограничена' : ' · truncated') : ''));
    } catch { notify(ru ? 'Экспорт недоступен' : 'Export unavailable'); }
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); notify(ru ? 'Скопировано' : 'Copied'); }
    catch { notify(ru ? 'Буфер обмена недоступен' : 'Clipboard unavailable'); }
  }
  return <div className="stack log-view">
    <div className="log-tools"><h1>{t('nav.logs')}</h1>
      <button onClick={() => pause(!paused)}>{paused ? (ru?'Возобновить':'Resume') : (ru?'Пауза':'Pause')}</button>
      <button onClick={() => reload(tick+1)}>{ru?'Обновить':'Refresh'}</button>
    </div>
    <nav className="log-tools">{tabs.filter(v => v !== 'system' || admin).map(v =>
      <button key={v} aria-pressed={tab === v} onClick={() => reset(v)}>{label(v)}</button>)}</nav>
    <section className="log-card">
      {operation && <div className="log-tools"><code>{operation}</code><button onClick={() => reset(tab)}>{ru?'Все операции':'All operations'}</button></div>}
      <div className="log-tools">
        <select aria-label={ru?'Поле поиска':'Search field'} value={field} onChange={e => {choose(e.target.value); find(''); update('cursor','');}}>
          <option value="query">{ru?'Все поля':'All fields'}</option>
          {['source','stage','code',...(tab==='models'?['model','provider','colleague']:tab==='events'?['task']:[])].map(k =>
            <option key={k} value={k}>{label(k)}</option>)}
        </select>
        <input type="search" maxLength={128} placeholder={ru?'ID, модель, код, этап':'ID, model, code, stage'} value={search} onChange={e => {find(e.target.value); if(params.has('cursor')) update('cursor','');}} />
        <select aria-label={ru?'Проект':'Project'} value={params.get('project')||''} onChange={e => update('project',e.target.value)}>
          <option value="">{ru?'Все проекты':'All projects'}</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select aria-label={ru?'Результат':'Result'} value={params.get('result')||''} onChange={e => update('result',e.target.value)}>
          <option value="">{ru?'Все результаты':'All results'}</option>
          <option value="errors">{ru?'Только ошибки':'Errors only'}</option>
          {tab==='models' && <option value="active">{ru?'В работе':'In progress'}</option>}
        </select>
        {[15,60,1440].map((n,i) => <button key={n} onClick={() => setRange({start:new Date(Date.now() - n*60000 - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16),end:''})}>{(ru?['15 мин','Час','Сутки']:['15 min','Hour','Day'])[i]}</button>)}
        <button onClick={() => reset(tab)}>{ru?'Сбросить':'Reset'}</button>
      </div>
      <div className="log-tools">
        {(['start','end'] as const).map(k => <label key={k}>{k==='start'?(ru?'С ':'From '):(ru?'До ':'To ')}
          <input type="datetime-local" value={range[k]} onChange={e => setRange({...range,[k]:e.target.value})} /></label>)}
        <button disabled={!rows.length} onClick={() => download('json')}>JSON</button>
        <button disabled={!rows.length} onClick={() => download('csv')}>CSV</button>
        <small>{ru?'До 500 записей без текстов и ключей':'Up to 500 rows without messages or keys'}</small>
      </div>
    </section>
    {fresh > 0 && <button className="button" onClick={() => reload(tick+1)}>{ru?'Новых записей':'New records'} · {fresh}</button>}
    <div role="status">{notice || error || (loading ? (ru?'Загрузка…':'Loading…') : !rows.length ? (ru?'Нет доступных записей по этим условиям':'No matching records') : '')}</div>
    <div className="log-grid">
      <section>
        {rows.map(r => <button className="log-row" key={r.id} aria-pressed={r.id===selected} onClick={() => select(r.id)}>
          <time title={new Date(r.at).toISOString()}>{new Date(r.at).toLocaleString(lang)}</time>
          <span><b>{label(r.stage)}</b><small>{r.code || r.data.model || r.operation.slice(0,8)}</small></span>
          <span className={failed(r)?'log-error':''}>{label(r.outcome)}</span>
        </button>)}
        {cursor && <button onClick={() => update('cursor',cursor)}>{ru?'Следующая страница':'Next page'}</button>}
        {params.has('cursor') && <button onClick={() => update('cursor','')}>{ru?'К новым':'Newest'}</button>}
      </section>
      <aside className="log-card">{!active ? <p>{ru?'Выберите запись, чтобы посмотреть этапы и диагностику.':'Select a row to inspect the operation.'}</p> : <>
        <strong>{label(active.stage)} · {label(active.outcome)}</strong>
        <p><small>{active.source} · {active.stage} · {new Date(active.at).toISOString()}</small></p>
        {active.code && <p className="log-error">{active.code} · {explain(active.code,ru)}</p>}
        {active.code === 'chatgpt_quota' && <p><a className="link" href="https://chatgpt.com/#settings/Usage" target="_blank" rel="noreferrer">ChatGPT · Usage</a></p>}
        <code>{active.operation}</code>
        <div className="log-tools">
          <button onClick={() => copy(active.operation)}>{ru?'Копировать ID':'Copy ID'}</button>
          <button onClick={() => copy([active.at,active.operation,active.stage,active.outcome,active.code].join(' · '))}>{ru?'Скопировать диагностику':'Copy diagnostics'}</button>
        </div>
        <dl>{Object.entries(active.data).map(([k,v]) => <div key={k}><dt>{label(k)}</dt><dd>{String(v)}</dd></div>)}</dl>
        <div className="log-tools">
          {active.data.discussion && <Link className="link" to={'/discussions/'+active.data.discussion}>{ru?'Обсуждение':'Discussion'}</Link>}
          {active.data.task && <Link className="link" to={'/tasks/'+active.data.task}>{ru?'Задача':'Task'}</Link>}
          {['models','auth'].includes(tab) && <Link className="link" to="/settings?section=models">{ru?'Подключения':'Connections'}</Link>}
        </div>
        {!operation ? <button onClick={() => {find('');setRange({start:'',end:''});set({tab,operation:active.operation});}}>{ru?'Все этапы операции':'Operation history'}</button> :
          <Timeline rows={rows} ru={ru} />}
      </>}</aside>
    </div>
  </div>;
}

function Timeline({rows,ru}:{rows: LogItem[];ru:boolean}) {
  const turn = rows.find(r => r.source==='turn');
  const result = rows.find(r => r.stage==='provider_result');
  const model = rows.find(r => r.source==='model');
  if (!turn && !model && !result) return null;
  const yes=ru?'Да':'Yes', no=ru?'Нет':'No', unknown=ru?'Неизвестно':'Unknown';
  return <div>
    <p>{ru?'Запрос отправлен':'Request sent'} · {result?.outcome==='ok'||result?.data.http ? yes : rows.some(r => r.stage==='budget') ? no : unknown}</p>
    <p>{ru?'Ответ завершён':'Response completed'} · {result?.outcome==='ok' ? yes : result?.code === 'chatgpt_incomplete' ? no : unknown}</p>
    <p>{ru?'Ответ опубликован':'Published'} · {turn && failed(turn) ? no : turn?.data.response ? yes : unknown}</p>
    {turn?.outcome === 'queued' && !rows.some(r => r.stage==='worker') && <p>{ru?'Пока нет подтверждения приёма задания воркером.':'Waiting for worker acknowledgement.'}</p>}
    <p>{ru?'Расход подтверждён':'Usage reported'} · {model?.data.input != null || model?.data.cost != null ? yes : unknown}</p>
    {turn && failed(turn) && result?.outcome==='ok' && <p className="log-error">{ru?'Провайдер ответил. Проверьте публикацию до повторного вызова.':'Provider responded. Check publication before retrying.'}</p>}
  </div>;
}
