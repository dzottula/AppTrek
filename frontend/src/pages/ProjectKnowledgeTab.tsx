import { Link, useParams } from 'react-router-dom';
import { useI18n } from '../i18n';
import { KnowledgeLibrary } from './KnowledgeLibrary';

/**
 * Вкладка «Знания» карточки проекта (PRJ-01.6, KNOW-02.2 §8): полноразмерный
 * контейнер с projectId из маршрута. Библиотека — единственная реализация
 * (KnowledgeLibrary), своего выбора проекта внутри вкладки нет; ссылки на
 * другие разделы и смена проекта защищены guard'ами библиотеки
 * (несохранённый текст, история браузера, устаревшие ответы).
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
      {projectId ? (
        <p className="hint">
          <Link className="link" to={`/projects/${projectId}/documents`}>
            {t('knowledgeTab.documentsLink')}
          </Link>
        </p>
      ) : null}
      <KnowledgeLibrary projectId={projectId ?? ''} />
    </div>
  );
}
