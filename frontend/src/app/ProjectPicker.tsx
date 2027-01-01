import { useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Project } from '../api/types';
import { useI18n } from '../i18n';
import { IconChevronDown, IconStar, cx } from '../shared/ui';
import { IconButton, Popover, SearchInput } from '../shared/ds';
import {
  FAV_PROJECTS_KEY,
  PROJECT_RECENCY_KEY,
  readStringArray,
  writeStringArray,
} from './storage';

export interface ProjectPickerProps {
  projects: Project[];
  currentProjectId: string | null;
}

export function resolveProjectSection(pathname: string): {
  projectId: string | null;
  section: string | null;
} {
  const match = /^\/projects\/([^/]+)(?:\/([^/]+))?/.exec(pathname);
  if (!match) {
    return { projectId: null, section: null };
  }
  return { projectId: match[1], section: match[2] ?? null };
}

/**
 * Выбор проекта на общем `Popover` дизайн-системы: поиск, избранные и
 * недавние проекты, переход с сохранением раздела и защита несохранённых
 * изменений через отменяемое событие `apptrek:before-navigate` (при отмене
 * слой остаётся открытым и адрес не меняется).
 */
export function ProjectPicker({ projects, currentProjectId }: ProjectPickerProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [favorites, setFavorites] = useState<string[]>(() =>
    readStringArray(FAV_PROJECTS_KEY),
  );

  const current = projects.find((project) => project.id === currentProjectId);
  const available = useMemo(
    () => projects.filter((project) => !project.archived),
    [projects],
  );

  const toggleFavorite = (id: string) => {
    setFavorites((currentFavorites) => {
      const next = currentFavorites.includes(id)
        ? currentFavorites.filter((item) => item !== id)
        : [...currentFavorites, id];
      writeStringArray(FAV_PROJECTS_KEY, next);
      return next;
    });
  };

  const selectProject = (id: string) => {
    const { projectId, section } = resolveProjectSection(location.pathname);
    // Keep the current project section when switching projects.
    const target =
      projectId && section
        ? `/projects/${id}/${section}`
        : `/projects/${id}/overview`;
    // Active forms (e.g. a dirty knowledge editor) may cancel the switch;
    // the popup stays open when they do.
    const proceed = window.dispatchEvent(
      new CustomEvent('apptrek:before-navigate', {
        detail: { to: target },
        cancelable: true,
      }),
    );
    if (!proceed) {
      return;
    }
    setOpen(false);
    setQuery('');
    navigate(target);
  };

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (project: Project) =>
    project.name.toLowerCase().includes(normalizedQuery) ||
    (project.description ?? '').toLowerCase().includes(normalizedQuery);

  const recency = readStringArray(PROJECT_RECENCY_KEY);
  const recencyKey = recency.join('|');
  const ordered = useMemo(() => {
    const recencyIds = recencyKey ? recencyKey.split('|') : [];
    const byRecency = [
      ...recencyIds.filter((id) => available.some((project) => project.id === id)),
      ...available
        .map((project) => project.id)
        .filter((id) => !recencyIds.includes(id)),
    ];
    const favoriteIds = byRecency.filter((id) => favorites.includes(id));
    const otherIds = byRecency.filter((id) => !favorites.includes(id));
    const byId = new Map(available.map((project) => [project.id, project]));
    return {
      favoriteProjects: favoriteIds
        .map((id) => byId.get(id))
        .filter((project): project is Project => Boolean(project))
        .filter(matches),
      otherProjects: otherIds
        .map((id) => byId.get(id))
        .filter((project): project is Project => Boolean(project))
        .filter(matches),
    };
  }, [available, favorites, normalizedQuery, recencyKey]);

  if (!currentProjectId) {
    return null;
  }

  const renderRow = (project: Project) => (
    <div className="ds-picker-row" key={project.id}>
      <button
        type="button"
        className={cx(
          'ds-menu-item',
          'ds-picker-item',
          project.id === currentProjectId && 'is-active',
        )}
        onClick={() => selectProject(project.id)}
        title={project.name}
        aria-current={project.id === currentProjectId ? 'page' : undefined}
      >
        <span className="ds-menu-item-label">{project.name}</span>
      </button>
      <IconButton
        size="sm"
        variant="ghost"
        className={cx('ds-picker-fav', favorites.includes(project.id) && 'is-on')}
        label={
          favorites.includes(project.id)
            ? t('shell.favoriteRemove')
            : t('shell.favoriteAdd')
        }
        aria-pressed={favorites.includes(project.id)}
        onClick={() => toggleFavorite(project.id)}
      >
        <IconStar size={14} />
      </IconButton>
    </div>
  );

  return (
    <Popover
      label={t('shell.switchProject')}
      className="ds-picker"
      triggerClassName="ds-picker-trigger"
      align="start"
      width={300}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQuery('');
        }
      }}
      initialFocus
      trigger={
        <>
          <span className="ds-picker-current">{current?.name ?? currentProjectId}</span>
          <IconChevronDown size={15} />
        </>
      }
    >
      <div className="ds-picker-content">
        <SearchInput
          ariaLabel={t('shell.projectSearch')}
          value={query}
          onChange={setQuery}
          placeholder={t('shell.projectSearch')}
        />
        {ordered.favoriteProjects.length > 0 ? (
          <>
            <div className="ds-picker-section">{t('shell.favorites')}</div>
            {ordered.favoriteProjects.map(renderRow)}
          </>
        ) : null}
        <div className="ds-picker-section">{t('shell.recents')}</div>
        <div className="ds-picker-list">
          {ordered.otherProjects.length > 0 ? (
            ordered.otherProjects.map(renderRow)
          ) : (
            <small className="ds-picker-empty">{t('shell.noProjects')}</small>
          )}
        </div>
      </div>
    </Popover>
  );
}
