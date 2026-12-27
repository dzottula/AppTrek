import {useState} from 'react';
import {assignLead, leadCommand} from '../api/client';
import type {Colleague, Project, Task, Participant, ProjectMember} from '../api/types';
import {describeApiError} from '../api/errors';
import {useApiClient, useAuth} from '../auth/AuthProvider';
import {useI18n} from '../i18n';

export interface ProjectLeadRow {member:ProjectMember; participant:Participant|null; colleague?:Pick<Colleague,'name'|'status'>|null}

export function ProjectLead({project, rows, refresh}:{
  project:Project; rows:ProjectLeadRow[]; refresh:()=>Promise<void>
}) {
  const {lang,t}=useI18n();
  const ru=lang==='ru';
  const client=useApiClient();
  const me=useAuth().session?.participant.id;
  const [next,setNext]=useState('');
  const [note,setNote]=useState('');
  const [pending,setPending]=useState(false);
  const [title,setTitle]=useState('');
  const [action,setAction]=useState('create');
  const [tasks,setTasks]=useState<Task[]>([]);
  const [task,setTask]=useState('');
  const [who,setWho]=useState('');
  const selected=tasks.find(t=>t.id===task);
  const label=(id:string)=>project.lead_candidates?.find(c=>c.id===id)?.name ?? rows.find(r=>r.member.participant_id===id)?.colleague?.name ??
    rows.find(r=>r.member.participant_id===id)?.participant?.display_name ?? id.slice(0,8);
  // Исполнителем — только активные участники: отключённый и архивный коллега
  // не выбирается (сервер ответит 422 invalid_assignee).
  const options=rows.filter(r=>!r.member.archived && r.member.role!=='viewer' &&
    !r.participant?.archived && r.participant?.kind!=='system' && !(r.colleague && r.colleague.status!=='active') &&
    r.member.participant_id!==project.lead_id)
    .map(({member,participant})=><option key={member.participant_id} value={member.participant_id}>
      {label(member.participant_id)}{participant?.kind==='human'?' @'+participant.handle:''}</option>);
  // Кандидаты в руководители берутся из lead_candidates: сервер помечает
  // отключённых и архивных коллег eligible=false.
  const candidates = project.lead_candidates?.filter(c=>c.eligible && c.id!==project.lead_id && c.id!==project.management?.advisor_id).map(c=>
    <option key={c.id} value={c.id}>{c.name} @{c.handle} · {c.kind==='human'?(ru?'Человек':'Human'):
      c.kind==='internal'?(ru?'Внутренний ИИ':'Internal AI'):(ru?'Внешний ИИ':'External AI')}</option>) ?? options;
  async function submit(job:()=>Promise<void>){
    setPending(true); setNote('');
    try {await job();}
    catch (err) {
      // Отказ сервера показывается текстом (например, 422 invalid_assignee).
      setNote(describeApiError(err,t).message);await refresh();
    }
    finally {setPending(false);}
  }
  return <section className="card stack">
    <h2>{ru?'Руководитель проекта':'Project lead'}</h2>
    <strong>{project.lead_id?label(project.lead_id):(ru?'Владельцу нужно выбрать руководителя':'Owner selection required')}</strong>
    <p className="hint">{ru?'Может создавать, планировать и запускать задачи низкого риска. Роль не даёт прав на приёмку и слияние.':'Can create, plan and start low-risk tasks. This role does not grant acceptance or merge permissions.'}</p>
    {!project.archived && project.role==='owner' && <details>
      <summary>{ru?'Передать руководство':'Transfer leadership'}</summary>
      <div className="stack">
        <p>{ru?'Выберите участника с правом работы в проекте. Наблюдателю сначала измените уровень доступа. Токены прежнего руководителя будут отозваны.':'Choose an active member. Promote viewers first. Previous lead tokens will be revoked.'}</p>
        <select value={next} aria-label={ru?'Новый руководитель':'New lead'} onChange={e=>setNext(e.target.value)}>
          <option value="">—</option>{candidates}</select>
        {next && <button className="button primary" disabled={pending} onClick={()=>void submit(async()=>{
          await assignLead(project.id,{previous:project.lead_id??null,version:project.lead_version??0,candidate:next});
          setNext('');await refresh();
        })}>{ru?'Подтвердить передачу':'Confirm transfer'} · {label(next)}</button>}
      </div>
    </details>}
    {!project.archived && project.lead_id && project.lead_id===me &&
      <details onToggle={e=>{if(e.currentTarget.open)void submit(async()=>setTasks(await client.listTasks(project.id)));}}>
        <summary>{ru?'Управление задачами низкого риска':'Low-risk task actions'}</summary>
        <div className="stack">
          <select aria-label={ru?'Действие':'Action'} value={action} onChange={e=>setAction(e.target.value)}>
            <option value="create">{ru?'Создать':'Create'}</option><option value="plan">{ru?'Запланировать':'Plan'}</option>
            <option value="start">{ru?'Запустить':'Start'}</option></select>
          {action==='create'?<input aria-label={ru?'Название задачи':'Task title'} value={title} onChange={e=>setTitle(e.target.value)}/>:
            <select aria-label={ru?'Задача':'Task'} value={task} onChange={e=>setTask(e.target.value)}>
              <option value="">—</option>{tasks.map(t=><option key={t.id} value={t.id}>#{t.number} {t.title}</option>)}</select>}
          {action==='start' && <select aria-label={ru?'Исполнитель':'Assignee'} value={who} onChange={e=>setWho(e.target.value)}><option value="">—</option>{options}</select>}
          <button className="button primary" disabled={pending || (action==='create'?!title.trim():!selected || (action==='start'&&!who))}
            onClick={()=>void submit(async()=>{
              const result=await leadCommand(project.id,project.lead_version??0,action==='create'?{action,title}:
                {action,task_id:task,version:selected?.version,...(action==='start'?{assignee_id:who}:{})});
              setTitle('');setTask('');setNote((ru?'Готово · ':'Done · ')+'#'+result.task.number);
              setTasks(await client.listTasks(project.id));
            })}>{ru?'Подтвердить действие':'Confirm action'}</button>
        </div>
      </details>}
    {note && <p role="status">{note}</p>}
  </section>;
}
