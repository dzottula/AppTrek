import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Project } from '../api/types';
import { useI18n } from '../i18n';
import { IconChevronDown, cx } from '../shared/ui';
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

export function ProjectPicker({ projects, currentProjectId }: ProjectPickerProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [favorites, setFavorites] = useState<string[]>(() =>
    readStringArray(FAV_PROJECTS_KEY),
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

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

  useEffect(() => {
    if (open) {
      searchRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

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
    <div className="project-option" key={project.id}>
      <button
        type="button"
        className={cx('nav', project.id === currentProjectId && 'active')}
        onClick={() => selectProject(project.id)}
        title={project.name}
      >
        {project.name}
      </button>
      <button
        type="button"
        className={cx('fav-toggle', favorites.includes(project.id) && 'on')}
        onClick={() => toggleFavorite(project.id)}
        aria-label={
          favorites.includes(project.id)
            ? t('shell.favoriteRemove')
            : t('shell.favoriteAdd')
        }
        aria-pressed={favorites.includes(project.id)}
        title={
          favorites.includes(project.id)
            ? t('shell.favoriteRemove')
            : t('shell.favoriteAdd')
        }
      >
        {favorites.includes(project.id) ? '★' : '☆'}
      </button>
    </div>
  );

  return (
    <div className="projectpicker" ref={containerRef}>
      <button
        type="button"
        className="row between"
        onClick={() => {
          setOpen((value) => !value);
          setQuery('');
        }}
        aria-expanded={open}
        aria-haspopup="true"
        title={t('shell.switchProject')}
      >
        <span className="selected-project">
          {current?.name ?? currentProjectId}
        </span>
        <IconChevronDown size={15} />
      </button>
      <div className="projectpop" hidden={!open} role="group" aria-label={t('shell.switchProject')}>
        <input
          ref={searchRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('shell.projectSearch')}
          aria-label={t('shell.projectSearch')}
        />
        {ordered.favoriteProjects.length > 0 ? (
          <>
            <div className="section">{t('shell.favorites')}</div>
            {ordered.favoriteProjects.map(renderRow)}
          </>
        ) : null}
        <div className="section">{t('shell.recents')}</div>
        {ordered.otherProjects.length > 0 ? (
          ordered.otherProjects.map(renderRow)
        ) : (
          <small>{t('shell.noProjects')}</small>
        )}
      </div>
    </div>
  );
}
