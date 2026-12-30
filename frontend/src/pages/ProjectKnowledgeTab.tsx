import { Link, useParams } from 'react-router-dom';
import { useI18n } from '../i18n';
import { EmptyState, Panel } from '../shared/ui';

/**
 * Вкладка «Знания» (PRJ-01.6, §8). Готовит полноразмерный контейнер и
 * передаёт ему идентификатор текущего проекта; библиотека знаний
 * разрабатывается параллельно в направлении KNOW и подключается отдельной
 * интеграционной задачей. До подключения — нейтральное пустое состояние,
 * без повторной реализации хранения и поиска документов.
 */
export function ProjectKnowledgeTab() {
  const { projectId } = useParams<{ projectId: string }>();
  const { t } = useI18n();

  return (
    <div
      className="stack knowledge-tab"
      data-testid="project-knowledge-tab"
      data-project-id={projectId ?? ''}
    >
      <div className="row-head">
        <div>
          <h2>{t('knowledgeTab.title')}</h2>
          <p className="muted">{t('knowledgeTab.subtitle')}</p>
        </div>
      </div>
      <Panel>
        <EmptyState description={t('knowledgeTab.placeholder')} />
        {projectId ? (
          <p className="hint">
            <Link className="link" to={`/projects/${projectId}/documents`}>
              {t('knowledgeTab.documentsLink')}
            </Link>
          </p>
        ) : null}
      </Panel>
    </div>
  );
}
