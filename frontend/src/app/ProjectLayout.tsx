import { useEffect } from 'react';
import { NavLink, Outlet, useLocation, useParams } from 'react-router-dom';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Avatar, cx } from '../shared/ui';
import { useProjects } from './ProjectsProvider';
import {
  isProjectSection,
  writeProjectSection,
  type ProjectSection,
} from './projectSections';

/** Восемь полноразмерных вкладок карточки проекта (PRJ-01.2, прототип v1.5). */
export const PROJECT_TABS: Array<{ key: ProjectSection; labelKey: TranslationKey }> = [
  { key: 'overview', labelKey: 'projectTab.overview' },
  { key: 'strategy', labelKey: 'projectTab.strategy' },
  { key: 'plan', labelKey: 'projectTab.plan' },
  { key: 'board', labelKey: 'projectTab.tasks' },
  { key: 'knowledge', labelKey: 'projectTab.knowledge' },
  { key: 'team', labelKey: 'projectTab.team' },
  { key: 'statistics', labelKey: 'projectTab.statistics' },
  { key: 'settings', labelKey: 'projectTab.settings' },
];

/**
 * Единый каркас карточки проекта: компактная общая шапка и восемь вкладок
 * с устойчивыми URL. Каждая вкладка рендерится в Outlet на всё рабочее
 * пространство.
 */
export function ProjectLayout() {
  const { projectId } = useParams<{ projectId: string }>();
  const location = useLocation();
  const { t } = useI18n();
  const { projects } = useProjects();

  const match = /^\/projects\/[^/]+\/([^/]+)/.exec(location.pathname);
  const section = match ? match[1] : null;

  useEffect(() => {
    if (projectId && isProjectSection(section)) {
      writeProjectSection(projectId, section);
    }
  }, [projectId, section]);

  const project = projects.find((entry) => entry.id === projectId);

  return (
    <div className="project-layout" data-testid="project-layout">
      <header className="project-header">
        <div className="row between wrap">
          <div className="row">
            <Avatar name={project?.name ?? projectId ?? ''} size={38} />
            <div>
              <h1>{project?.name ?? projectId}</h1>
              {section === 'overview' && project?.description ? (
                <p className="muted">{project.description}</p>
              ) : null}
            </div>
          </div>
          {project ? (
            <span className="chip">
              {project.archived
                ? t('project.status.archived')
                : t('project.status.active')}
            </span>
          ) : null}
        </div>
        <nav
          className="project-tabs"
          aria-label={t('projectTab.aria')}
          data-testid="project-tabs"
        >
          {PROJECT_TABS.map((tab) => (
            <NavLink
              key={tab.key}
              to={`/projects/${projectId}/${tab.key}`}
              className={({ isActive }) => cx('project-tab', isActive && 'active')}
            >
              {t(tab.labelKey)}
            </NavLink>
          ))}
        </nav>
      </header>
      <div className="project-workspace">
        <Outlet />
      </div>
    </div>
  );
}
