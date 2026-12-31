import { useCallback, useEffect, useRef, useState } from 'react';
import { useApiClient } from '../auth/AuthProvider';
import { describeApiError } from '../api/errors';
import type { Project } from '../api/types';
import { useAsyncData } from '../app/useAsyncData';
import { ErrorBanner } from '../components/ErrorBanner';
import { useI18n } from '../i18n';
import { EmptyState, LoadingState } from '../shared/ui';
import { KnowledgeLibrary } from './KnowledgeLibrary';

/**
 * Глобальный раздел «Знания» (/knowledge): та же библиотека KNOW-02, что и во
 * вкладке карточки проекта, со своим выбором проекта. Выбор проекта не
 * дублирует логику библиотеки — идентификатор передаётся пропсом, а
 * несохранённый текст защищён: смена проекта через onDirtyChange просит
 * подтверждение, остальное охраняет сама библиотека (guard истории браузера,
 * перехват ссылок, beforeunload). Устаревшие ответы проектов отбрасывает
 * useAsyncData.
 */
export function Knowledge() {
  const { t } = useI18n();
  const client = useApiClient();
  const projectsState = useAsyncData(() => client.listProjects(), [client]);

  const [projectId, setProjectId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const dirtyRef = useRef(false);

  const projects: Project[] = projectsState.data ?? [];

  useEffect(() => {
    const loaded = projectsState.data;
    if (!loaded) {
      return;
    }
    setProjectId((current) =>
      loaded.some((project) => project.id === current)
        ? current
        : loaded[0]?.id ?? '',
    );
  }, [projectsState.data]);

  useEffect(() => {
    if (projectsState.error) {
      setError(describeApiError(projectsState.error, t).message);
    }
  }, [projectsState.error, t]);

  const handleDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  function handleProjectChange(next: string) {
    if (next === projectId) {
      return;
    }
    if (dirtyRef.current && !window.confirm(t('knowledge.editor.unsaved'))) {
      return;
    }
    setProjectId(next);
  }

  if (projectsState.loading) {
    return (
      <div className="stack">
        <LoadingState label={t('common.loading')} />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('knowledge.title')}</h1>
          <p className="muted">{t('knowledge.subtitle')}</p>
        </div>
      </div>
      <ErrorBanner message={error} />
      {projects.length === 0 ? (
        <EmptyState description={t('knowledge.noProjects')} />
      ) : (
        <>
          <label className="field knowledge-project">
            <span>{t('common.project')}</span>
            <select
              value={projectId}
              onChange={(event) => handleProjectChange(event.target.value)}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <KnowledgeLibrary projectId={projectId} onDirtyChange={handleDirtyChange} />
        </>
      )}
    </div>
  );
}
