import { useEffect } from 'react';
import { Outlet, useLocation, useParams } from 'react-router-dom';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Avatar, LinkTabs, StatusBadge } from '../shared/ds';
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
 * с устойчивыми URL (`LinkTabs` дизайн-системы: `<nav>` + `aria-current`).
 * Каждая вкладка рендерится в Outlet на всё рабочее пространство.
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
  const activeTab = inPlanWorkspace
    ? 'plan'
    : section && PROJECT_TABS.some((tab) => tab.key === section)
      ? section
      : '';

  return (
    <div className="ds-project-layout" data-testid="project-layout">
      <header className="ds-project-header">
        <div className="ds-project-header-row">
          <div className="ds-project-title">
            <Avatar name={project?.name ?? projectId ?? ''} size={38} />
            <div className="ds-project-title-text">
              <h1>{project?.name ?? projectId}</h1>
              {section === 'overview' && project?.description ? (
                <p className="muted">{project.description}</p>
              ) : null}
            </div>
          </div>
          {project ? (
            <StatusBadge tone={project.archived ? 'neutral' : 'success'}>
              {project.archived
                ? t('project.status.archived')
                : t('project.status.active')}
            </StatusBadge>
          ) : null}
        </div>
        <LinkTabs
          ariaLabel={t('projectTab.aria')}
          value={activeTab}
          items={PROJECT_TABS.map((tab) => ({
            id: tab.key,
            label: t(tab.labelKey),
            to: `/projects/${projectId}/${tab.key}`,
          }))}
        />
        {inPlanWorkspace ? (
          <LinkTabs
            className="ds-project-subnav"
            ariaLabel={t('plan.subnavAria')}
            value={section === 'board' ? 'board' : 'plan'}
            items={[
              {
                id: 'plan',
                label: t('plan.subnavPlan'),
                to: `/projects/${projectId}/plan`,
              },
              {
                id: 'board',
                label: t('plan.subnavTasks'),
                to: `/projects/${projectId}/board`,
              },
            ]}
          />
        ) : null}
      </header>
      <div className="ds-project-workspace">
        <Outlet />
      </div>
    </div>
  );
}
