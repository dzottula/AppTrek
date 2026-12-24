import { useState } from 'react';
import { assignSecretary, linkIdentity } from '../../api/client';
import type { Colleague } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useI18n } from '../../i18n';

export function mention(name: string) {
  const latin = 'a b v g d e yo zh z i y k l m n o p r s t u f h ts ch sh sch _ y _ e yu ya'.split(' ');
  return Array.from(name.trim().toLowerCase(), c => latin['абвгдеёжзийклмнопрстуфхцчшщъыьэюя'.indexOf(c)] ?? c)
    .join('').replace(/[^a-z0-9._-]+/g,'-').slice(0,32);
}

/**
 * Служебные действия с карточкой: связь с участником для легаси-коллег и
 * передача роли системного секретаря. Имя, handle и роль редактируются
 * штатной формой карточки (PATCH).
 */
export function SecretaryEditor({row, reload}:{row:Colleague; reload:()=>Promise<void>}) {
  const ru = useI18n().lang === 'ru';
  const client = useApiClient();
  const [all,setAll] = useState<Colleague[]>();
  const [next,setNext] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const current = all?.find(c => c.role === 'system_secretary');
  const assigned = row.role === 'system_secretary';
  if (row.participant_id && row.kind !== 'internal') {
    return null;
  }
  async function act(job:()=>Promise<void>) {
    setBusy(true); setError('');
    try { await job(); }
    catch { setError(ru ? 'Проверьте права и обновите данные карточки.' : 'Check permissions and reload the profile.'); }
    finally {setBusy(false);}
  }
  return <section className="card stack">
    {!row.participant_id && <button className="button" disabled={busy} onClick={()=>void act(async()=>{
      await linkIdentity(row.id); await reload();
    })}>{ru?'Сделать доступным для добавления в проекты':'Make available for project teams'}</button>}
    {row.kind==='internal' && <label className="row"><input type="checkbox" role="switch" checked={assigned}
      disabled={busy} onChange={()=>void act(async()=>{setAll(await client.listColleagues());setNext(assigned?'':row.id);})}/>
      {ru?'Секретарь':'Secretary'}</label>}
    {all && <div className="stack">
      <strong>{current?.name ?? '—'} → {all.find(c=>c.id===next)?.name ?? '…'}</strong>
      {assigned && <select aria-label={ru?'Преемник':'Successor'} value={next} onChange={e=>setNext(e.target.value)}>
        <option value="">{ru?'Выберите преемника':'Choose successor'}</option>
        {all.filter(c=>c.id!==row.id && c.kind==='internal' && c.status==='active').map(c=>
          <option key={c.id} value={c.id}>{c.name} @{c.handle}</option>)}</select>}
      <button className="button primary" disabled={!next || busy} onClick={()=>void act(async()=>{
        await assignSecretary({candidate:next,previous:current?.id??null,version:current?.seat_version??0});
        setAll(undefined); await reload();
        window.dispatchEvent(new Event('secretary-updated'));
      })}>{ru?'Передать полномочия':'Transfer authority'}</button>
      <button className="button" onClick={()=>setAll(undefined)}>{ru?'Отмена':'Cancel'}</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
