import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import type { Project } from '../api/types';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { useProjects } from '../app/ProjectsProvider';
import {
  FAV_PROJECTS_KEY,
  readStringArray,
  writeStringArray,
} from '../app/storage';
import { useAsyncData } from '../app/useAsyncData';
import { useEventReload } from '../app/useEventReload';
import { loadProjectTaskCounts, slugifyName } from '../app/projectData';
import {
  Avatar,
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  FormField,
  LoadingState,
  SearchInput,
  Tabs,
} from '../shared/ui';

type CatalogFilter = 'all' | 'fav' | 'archive';

function Catalog() {
  const { t } = useI18n();
  const client = useApiClient();
  const { projects, loading, error, reload } = useProjects();
  const navigate = useNavigate();

  const [searchParams, setSearchParams] = useSearchParams();
  const paramFilter = searchParams.get('filter');
  const [filter, setFilter] = useState<CatalogFilter>(() =>
    paramFilter === 'archive' || paramFilter === 'fav' ? paramFilter : 'all',
  );
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (paramFilter === 'archive' || paramFilter === 'fav' || paramFilter === 'all') {
      setFilter(paramFilter);
    }
  }, [paramFilter]);

  const autoCreate = searchParams.get('create') === '1';
  const clearAutoCreate = useCallback(() => {
    if (searchParams.get('create')) {
      const next = new URLSearchParams(searchParams);
      next.delete('create');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const changeFilter = useCallback(
    (id: CatalogFilter) => {
      setFilter(id);
      const next = new URLSearchParams(searchParams);
      if (id === 'all') {
        next.delete('filter');
      } else {
        next.set('filter', id);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );
  const [favorites, setFavorites] = useState<string[]>(() =>
    readStringArray(FAV_PROJECTS_KEY),
  );

  useEventReload(() => reload(), (event) => event.type.startsWith('project.'));

  const visibleProjects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return projects.filter((project) => {
      if (filter === 'archive' && !project.archived) {
        return false;
      }
      if (filter === 'all' && project.archived) {
        return false;
      }
      if (filter === 'fav' && (!favorites.includes(project.id) || project.archived)) {
        return false;
      }
      if (needle) {
        const haystack = `${project.name} ${project.slug} ${project.description ?? ''}`.toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
      }
      return true;
    });
  }, [projects, filter, favorites, query]);

  const taskCounts = useAsyncData(
    () => loadProjectTaskCounts(client, visibleProjects),
    [client, visibleProjects],
  );

  const toggleFavorite = useCallback((projectId: string) => {
    setFavorites((current) => {
      const next = current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId];
      writeStringArray(FAV_PROJECTS_KEY, next);
      return next;
    });
  }, []);

  const emptyByFilter: Record<CatalogFilter, string> = {
    all: t('projects.empty'),
    fav: t('projects.emptyFav'),
    archive: t('projects.emptyArchive'),
  };

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('projects.title')}</h1>
          <p className="muted">{t('projects.subtitle')}</p>
        </div>
        <CreateProjectButton
          autoOpen={autoCreate}
          onAutoOpen={clearAutoCreate}
          onCreated={(created) => {
            reload();
            navigate(`/projects/${created.id}/overview`);
          }}
        />
      </div>

      <Tabs
        tabs={[
          { id: 'all', label: t('projects.filterAll') },
          { id: 'fav', label: t('projects.filterFav') },
          { id: 'archive', label: t('projects.filterArchive') },
        ]}
        active={filter}
        onChange={(id) => changeFilter(id as CatalogFilter)}
        ariaLabel={t('projects.title')}
      />

      <SearchInput
        value={query}
        onChange={setQuery}
        placeholder={t('projects.search')}
        ariaLabel={t('projects.search')}
        clearLabel={t('common.close')}
      />

      {error ? <ErrorState description={error} /> : null}
      {loading && !error ? <LoadingState label={t('projects.loading')} /> : null}
      {!loading && !error && visibleProjects.length === 0 ? (
        <>
          <EmptyState description={emptyByFilter[filter]} />
          {filter === 'all' ? (
            <p className="muted">{t('projects.emptyHint')}</p>
          ) : null}
        </>
      ) : null}

      {visibleProjects.length > 0 ? (
        <ul className="project-grid">
          {visibleProjects.map((project) => {
            const count = taskCounts.data?.find(
              (entry) => entry.project.id === project.id,
            )?.count;
            const fav = favorites.includes(project.id);
            return (
              <li className="project-card" key={project.id}>
                <div className="project-card-head">
                  <Avatar name={project.name} />
                  <h3>{project.name}</h3>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={fav ? t('shell.favoriteRemove') : t('shell.favoriteAdd')}
                    title={fav ? t('shell.favoriteRemove') : t('shell.favoriteAdd')}
                    aria-pressed={fav}
                    onClick={() => toggleFavorite(project.id)}
                  >
                    {fav ? '★' : '☆'}
                  </button>
                </div>
                {project.description ? (
                  <p className="muted project-description">{project.description}</p>
                ) : null}
                <div className="chips">
                  <Badge tone={project.archived ? 'neutral' : 'accent'}>
                    {project.archived
                      ? t('project.status.archived')
                      : t('project.status.active')}
                  </Badge>
                  <span className="chip">
                    {t('projects.role')}: {project.role ?? '—'}
                  </span>
                  <span className="chip">
                    {t('projects.tasks')}:{' '}
                    {taskCounts.loading
                      ? '…'
                      : count === null || count === undefined
                        ? '—'
                        : count}
                  </span>
                </div>
                <div className="project-card-foot">
                  <span className="muted">{project.slug}</span>
                  <Link className="btn primary" to={`/projects/${project.id}/overview`}>
                    {t('projects.open')}
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {taskCounts.error ? (
        <p className="muted" role="status">
          {t('myWork.partial')}
        </p>
      ) : null}
    </div>
  );
}

function CreateProjectButton({
  onCreated,
  autoOpen = false,
  onAutoOpen,
}: {
  onCreated: (project: Project) => void;
  autoOpen?: boolean;
  onAutoOpen?: () => void;
}) {
  const { t } = useI18n();
  const client = useApiClient();

  const [open, setOpen] = useState(false);

  // Запрос открытия формы из бокового списка проектов (PRJ-01.2).
  useEffect(() => {
    if (autoOpen) {
      setOpen(true);
      onAutoOpen?.();
    }
  }, [autoOpen, onAutoOpen]);
  const [lead,setLead] = useState('');
  const session=useAuth().session;
  const ru=useI18n().lang==='ru';
  const admin=session?.memberships.some(m=>m.scope_kind==='instance' && m.role==='admin');
  const participants=useAsyncData(()=>admin && open ? client.listParticipants() : Promise.resolve([]),[admin,client,open]);
  const [name, setName] = useState('');
  const [slugEdited, setSlugEdited] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // The auto-slug follows the name until the user edits it manually.
  const slug = slugTouched ? slugEdited : slugifyName(name);

  const nameValid = name.trim().length > 0;

  const reset = useCallback(() => {
    setName('');
    setSlugEdited('');
    setSlugTouched(false);
    setDescription('');
    setAdvanced(false);
    setFormError(null);
    setOpen(false);
  }, []);

  async function submit() {
    if (!nameValid) {
      setFormError(t('projects.nameRequired'));
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const created = await client.createProject({
        name: name.trim(),
        slug,
        description: description.trim() || null,
        ...(lead ? {lead_id:lead} : {}),
      });
      setCreating(false);
      setLead('');
      setOpen(false);
      onCreated(created);
    } catch (err) {
      setFormError(describeApiError(err, t).message);
      setCreating(false);
    }
  }

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        {t('projects.new')}
      </Button>
      <Dialog
        open={open}
        onClose={() => (creating ? undefined : reset())}
        title={t('projects.createTitle')}
        actions={
          <>
            <Button onClick={reset} disabled={creating}>
              {t('projects.cancel')}
            </Button>
            <Button
              variant="primary"
              pending={creating}
              disabled={!nameValid}
              onClick={() => void submit()}
            >
              {creating ? t('projects.creating') : t('projects.create')}
            </Button>
          </>
        }
      >
        <FormField
          label={t('projects.name')}
          htmlFor="project-create-name"
          error={!nameValid && formError ? formError : undefined}
          hint={nameValid ? undefined : t('projects.nameRequired')}
        >
          <input
            id="project-create-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={200}
            autoFocus
            required
          />
        </FormField>
        <FormField
          label={t('projects.description')}
          htmlFor="project-create-description"
        >
          <textarea
            id="project-create-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={2000}
            rows={3}
          />
        </FormField>
        <label className="field">{ru?'Руководитель проекта':'Project lead'}
          <select value={lead} onChange={e=>setLead(e.target.value)}>
            <option value="">{session?.participant.display_name} ({ru?'я':'me'})</option>
            {participants.data?.filter(p=>!p.archived && p.kind!=='system' && p.id!==session?.participant.id).map(p=>
              <option key={p.id} value={p.id}>{p.display_name} @{p.handle}</option>)}
          </select>
          {lead && <small>{ru?'Будет добавлен в команду как участник.':'Will join the team as a member.'}</small>}
        </label>
        {formError ? <ErrorState description={formError} /> : null}
        <details
          open={advanced}
          onToggle={(event) =>
            setAdvanced((event.target as HTMLDetailsElement).open)
          }
        >
          <summary>{t('projects.advanced')}</summary>
          <FormField
            label={t('projects.slug')}
            htmlFor="project-create-slug"
            hint={slugTouched ? t('projects.slugHint') : t('projects.slugAutoNote')}
          >
            <input
              id="project-create-slug"
              value={slug}
              onChange={(event) => {
                setSlugTouched(true);
                setSlugEdited(event.target.value);
              }}
              pattern="[a-z0-9][a-z0-9-]{1,63}"
              minLength={2}
              maxLength={64}
              required
            />
          </FormField>
        </details>
      </Dialog>
    </>
  );
}

export function Projects() {
  return <Catalog />;
}
