import { useEffect } from 'react';
import { Link, NavLink, Outlet, useLocation, useParams } from 'react-router-dom';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Avatar, cx } from '../shared/ui';
import { useProjects } from './ProjectsProvider';
import {
  isProjectSection,
  writeProjectSection,
  type ProjectSection,
} from './projectSections';

/**
 * Пять основных полноразмерных вкладок карточки проекта (PRJ-01.6, концепция
 * «Идеи» и прототип v1.6) и сохранённые дополнительные разделы проекта.
 * «План работ» объединяет управленческий план и подсистему задач: отдельный
 * раздел `board` остаётся устойчивым URL и открывается внутри вкладки.
 */
export const PROJECT_TABS: Array<{ key: ProjectSection; labelKey: TranslationKey }> = [
  { key: 'overview', labelKey: 'projectTab.overview' },
  { key: 'strategy', labelKey: 'projectTab.strategy' },
  { key: 'plan', labelKey: 'projectTab.plan' },
  { key: 'ideas', labelKey: 'projectTab.ideas' },
  { key: 'knowledge', labelKey: 'projectTab.knowledge' },
  { key: 'team', labelKey: 'projectTab.team' },
  { key: 'statistics', labelKey: 'projectTab.statistics' },
  { key: 'settings', labelKey: 'projectTab.settings' },
];

/** Разделы, которые относятся к вкладке «План работ». */
export const PLAN_WORKSPACE_SECTIONS: readonly string[] = ['plan', 'board'];

/**
 * Единый каркас карточки проекта: компактная общая шапка и вкладки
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
  const inPlanWorkspace = section !== null && PLAN_WORKSPACE_SECTIONS.includes(section);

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
          {PROJECT_TABS.map((tab) => {
            const active =
              tab.key === section ||
              (tab.key === 'plan' && inPlanWorkspace);
            return (
              <Link
                key={tab.key}
                to={`/projects/${projectId}/${tab.key}`}
                className={cx('project-tab', active && 'active')}
                aria-current={active ? 'page' : undefined}
              >
                {t(tab.labelKey)}
              </Link>
            );
          })}
        </nav>
        {inPlanWorkspace ? (
          <nav
            className="plan-subnav"
            aria-label={t('plan.subnavAria')}
            data-testid="plan-subnav"
          >
            <NavLink
              to={`/projects/${projectId}/plan`}
              className={({ isActive }) => cx('project-tab', isActive && 'active')}
            >
              {t('plan.subnavPlan')}
            </NavLink>
            <NavLink
              to={`/projects/${projectId}/board`}
              className={({ isActive }) => cx('project-tab', isActive && 'active')}
            >
              {t('plan.subnavTasks')}
            </NavLink>
          </nav>
        ) : null}
      </header>
      <div className="project-workspace">
        <Outlet />
      </div>
    </div>
  );
}
