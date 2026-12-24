import { mention } from './SecretaryEditor';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../../api/errors';
import type { Colleague, ModelConfig, ModelProvider } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useAsyncData } from '../useAsyncData';
import { useI18n } from '../../i18n';
import { Avatar, Badge, EmptyState, ErrorState, LoadingState } from '../../shared/ui';
import { portraitForColleague } from '../../shared/ui/portraits';
import { colleagueStatusLabel } from '../colleagueStatus';
import { ModelConfigSelect } from './ModelConfigSelect';
import { availableModelConfigs, modelOptionsAvailability } from './modelAvailability';

export function DashaSection() {
  const { t } = useI18n();
  const client = useApiClient();

  const colleagues = useAsyncData(() => client.listColleagues(), [client]);
  useEffect(()=>{
    const refresh = () => colleagues.reload();
    window.addEventListener('secretary-updated',refresh);
    return ()=>window.removeEventListener('secretary-updated',refresh);
  },[colleagues.reload]);
  const dasha = (colleagues.data ?? []).find(
    (colleague: Colleague) => colleague.role === 'system_secretary',
  );

  return (
    <div className="stack">
      {colleagues.loading ? <LoadingState label={t('common.loading')} /> : null}
      {colleagues.error ? (
        <ErrorState
          description={describeApiError(colleagues.error, t).message}
          onRetry={colleagues.reload}
          retryLabel={t('common.retry')}
        />
      ) : null}

      {dasha ? (
        <div className="card row-head" data-testid="settings-dasha-card">
          <div className="row">
            <Avatar name={dasha.name} portrait={portraitForColleague(dasha)} />
            <div>
              <h3>{dasha.name}</h3>
              <p className="muted">
                @{dasha.handle} · {colleagueStatusLabel(dasha.status, t)}
              </p>
            </div>
          </div>
          <div className="row-actions">
            <Badge tone="accent">{t('colleagues.role.system_secretary')}</Badge>
            <Link
              className="link"
              to={`/colleagues/${dasha.id}?tab=config`}
              data-testid="settings-dasha-open"
            >
              {t('settings.dashaOpenConfig')}
            </Link>
          </div>
        </div>
      ) : null}

      {!colleagues.loading && !colleagues.error && !dasha ? (
        <div data-testid="settings-dasha-missing">
          <EmptyState description={t('settings.dashaMissing')} />
          <InitialSecretary reload={colleagues.reload} />
          <p className="hint" role="status">
            {t('settings.dashaCreateSeparate')}
          </p>
        </div>
      ) : null}

      <p className="hint" role="status">
        {t('settings.dashaNote')}
      </p>

    </div>
  );
}

function InitialSecretary({reload}: {reload: () => void}) {
  const {lang,t}=useI18n();
  const ru=lang==='ru';
  const client=useApiClient();
  const [name,setName]=useState(ru?'Даша':'Dasha');
  const [handle,setHandle]=useState('dasha');
  const [configs,setConfigs]=useState<ModelConfig[]>();
  const [providers,setProviders]=useState<ModelProvider[]|null>(null);
  const [providersError,setProvidersError]=useState('');
  const [model,setModel]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const availability = useMemo(
    () => modelOptionsAvailability(configs ?? [], providers), [configs, providers]);
  async function submit() {
    setBusy(true);
    setError('');
    try {
      if (!configs) {
        // Модели и провайдеры загружаются независимо: отказ провайдеров не
        // прячет модели — они показываются заблокированными с причиной.
        const [modelsRes,providersRes]=await Promise.allSettled([client.listModelConfigs(),client.listModelProviders()]);
        if (modelsRes.status==='rejected') throw modelsRes.reason;
        const loadedProviders = providersRes.status==='fulfilled' ? providersRes.value : null;
        setConfigs(modelsRes.value);
        setProviders(loadedProviders);
        setProvidersError(providersRes.status==='fulfilled' ? '' : describeApiError(providersRes.reason,t).message);
        setModel(availableModelConfigs(modelsRes.value, modelOptionsAvailability(modelsRes.value, loadedProviders))[0]?.id ?? '');
        return;
      }
      await client.createColleague({
        name:name.trim(),handle,kind:'internal',role:'system_secretary',temperature:0.2,
        max_tokens:null,model_config_id:model,
        persona_text:ru?'Помогай команде с документами и задачами. Отвечай точно, ссылайся на источники. Если данных недостаточно, задай вопрос.':
          'Help the team with documents and tasks. Be precise, cite sources and ask when information is missing.',
      });
      setConfigs(undefined);
      reload();
    } catch (e) {setError(describeApiError(e,t).message);}
    finally {setBusy(false);}
  }
  return <div className="stack">
    {configs && <>
      <label>{ru?'Имя':'Name'}<input value={name} maxLength={100} onChange={e=>{
        setName(e.target.value); setHandle(mention(e.target.value));
      }}/></label>
      <label>{ru?'Упоминание без @':'Handle without @'}<input value={handle} maxLength={32}
        onChange={e=>setHandle(e.target.value)}/></label>
      <label>{ru?'Модель':'Model'}<ModelConfigSelect id="settings-dasha-model" value={model}
        onChange={setModel} configs={configs} availability={availability}/></label>
      {providersError && <p className="error-banner" role="alert">{t('models.providersLoadError')} {providersError}</p>}
      <button className="button" disabled={busy} onClick={()=>{setConfigs(undefined);setModel('');setProvidersError('');setError('');}}>
        {ru?'Отмена':'Cancel'}</button>
    </>}
    <button className="button primary" disabled={busy || (!!configs && (!name.trim() || !model ||
      !/^[a-z0-9._-]{1,32}$/.test(handle)))} onClick={()=>void submit()}>
      {configs?(ru?'Создать и назначить':'Create and assign'):(ru?'Новый секретарь':'New secretary')}
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
