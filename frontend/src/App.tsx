import { Logs } from './pages/Logs';
import {
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router-dom';
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import { AuthProvider, useApiClient, useAuth } from './auth/AuthProvider';
import { describeApiError } from './api/errors';
import type { AppTrekApiClient } from './api/client';
import type {
  Colleague,
  Discussion,
  ProjectDocument,
  Task,
} from './api/types';
import { AppShell } from './app/AppShell';
import {
  ENTITY_KEEP_OPEN_STATE,
  matchEntityRoute,
  type BackgroundLocation,
  type EntityRouteMatch,
} from './app/entityRoutes';
import { Board } from './pages/Board';
import { DiscussionsPage } from './pages/Discussions';
import { DocumentsPage } from './pages/Documents';
import { GlobalOverview } from './pages/GlobalOverview';
import { GlobalStatistics } from './pages/GlobalStatistics';
import { InvitationAccept } from './pages/InvitationAccept';
import { Knowledge } from './pages/Knowledge';
import { Login } from './pages/Login';
import { MyWork } from './pages/MyWork';
import { Profile } from './pages/Profile';
import { ProjectIdeas } from './pages/ProjectIdeas';
import { ProjectKnowledgeTab } from './pages/ProjectKnowledgeTab';
import { ProjectLayout } from './app/ProjectLayout';
import { lastProjectSection } from './app/projectSections';
import { ProjectOverview } from './pages/ProjectOverview';
import { ProjectPlanTab } from './pages/ProjectPlanTab';
import { ProjectPulse } from './pages/ProjectPulse';
import { ProjectSettings } from './pages/ProjectSettings';
import { ProjectStatistics } from './pages/ProjectStatistics';
import { ProjectStrategy } from './pages/ProjectStrategy';
import { ProjectTeam } from './pages/ProjectTeam';
import { Projects } from './pages/Projects';
import { Settings } from './pages/Settings';
import { Setup } from './pages/Setup';
import { Skills } from './pages/Skills';
import { Team } from './pages/Team';
import { SectionUnavailable } from './pages/SectionUnavailable';
import { useI18n } from './i18n';
import type { TranslationKey } from './i18n/ru';
import { EventStreamProvider } from './realtime/EventStreamProvider';
import { useTheme } from './theme/ThemeProvider';
import { BrandLogo, Button, IconButton, LoadingState, ErrorState } from './shared/ui';
import { IconLanguage, IconTheme, ToastProvider } from './shared/ui';
import { useContextPanel } from './app/context/ContextPanelProvider';

// Стенд /ui-kit — только для dev: в production-сборке динамический импорт
// вырезается вместе с мёртвой веткой и не попадает в бандл.
let UiKitDevApp: ComponentType | null = null;
if (import.meta.env.DEV) {
  UiKitDevApp = lazy(() => import('./ui-kit/UiKitApp'));
}

function GuestTopbar() {
  const { t, lang, toggleLang } = useI18n();
  const { toggleTheme } = useTheme();

  return (
    <header className="guest-topbar">
      <Link className="brand" to="/login">
        <BrandLogo variant="horizontal" />
      </Link>
      <div className="controls">
        <IconButton
          label={t('topbar.languageToggle')}
          onClick={toggleLang}
        >
          <IconLanguage size={16} />
          <span aria-hidden="true">{lang.toUpperCase()}</span>
        </IconButton>
        <IconButton
          label={t('topbar.themeToggle')}
          onClick={toggleTheme}
        >
          <IconTheme size={16} />
        </IconButton>
      </div>
    </header>
  );
}

function GuestRoutes() {
  return (
    <div className="auth-shell">
      <GuestTopbar />
      <main className="auth-main">
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/setup" element={<Setup />} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function InvitationRoutes() {
  return (
    <div className="auth-shell">
      <GuestTopbar />
      <main className="auth-main">
        <Routes>
          <Route path="/invitations/accept" element={<InvitationAccept />} />
        </Routes>
      </main>
    </div>
  );
}

function ProjectIndexRedirect() {
  const { projectId } = useParams<{ projectId: string }>();
  // Восстановление последнего открытого раздела проекта (PRJ-01.2).
  const section = projectId ? lastProjectSection(projectId) : 'overview';

  return <Navigate to={`/projects/${projectId}/${section}`} replace />;
}

// --- Адресуемые карточки сущностей (CR-01/CR-02) -----------------------------

type EntityLoaderKind = 'task' | 'discussion' | 'document' | 'colleague';

interface EntityLoadResult {
  id: string;
  projectId: string | null;
}

const ENTITY_LOADERS: Record<
  EntityLoaderKind,
  (client: AppTrekApiClient, id: string) => Promise<EntityLoadResult>
> = {
  task: async (client, id) => {
    const task: Task = await client.getTask(id);
    return { id: task.id, projectId: task.project_id };
  },
  discussion: async (client, id) => {
    const discussion: Discussion = await client.getDiscussion(id);
    return { id: discussion.id, projectId: discussion.project_id };
  },
  document: async (client, id) => {
    const document: ProjectDocument = await client.getDocument(id);
    return { id: document.id, projectId: document.project_id };
  },
  colleague: async (client, id) => {
    const colleague: Colleague = await client.getColleague(id);
    return { id: colleague.id, projectId: null };
  },
};

const ENTITY_LOADING_KEY: Record<EntityLoaderKind, TranslationKey> = {
  task: 'task.loading',
  discussion: 'discussions.loadingEntity',
  document: 'documents.loadingEntity',
  colleague: 'cp.loading',
};

function fallbackPathFor(kind: EntityLoaderKind, projectId: string | null): string {
  if (kind === 'colleague' || !projectId) {
    return '/team';
  }
  if (kind === 'discussion') {
    return `/projects/${projectId}/discussions`;
  }
  if (kind === 'document') {
    return `/projects/${projectId}/documents`;
  }
  return `/projects/${projectId}/board`;
}

function EntityFallbackScreen({
  match,
  loaded,
}: {
  match: EntityRouteMatch;
  loaded: EntityLoadResult;
}) {
  switch (match.kind) {
    case 'task':
      return <Board projectIdOverride={loaded.projectId ?? undefined} />;
    case 'discussion':
      return loaded.projectId ? (
        <DiscussionsPage projectIdOverride={loaded.projectId} />
      ) : null;
    case 'document':
      return loaded.projectId ? (
        <DocumentsPage projectIdOverride={loaded.projectId} />
      ) : null;
    case 'colleague':
      return <Team />;
  }
}

/**
 * Адресуемая карточка сущности. При открытии с исходного экрана (есть
 * запомненный фон) панель открывается сразу поверх оставшегося смонтированным
 * раздела, данные загружает сама панель. Прямой URL без фона загружает
 * сущность и заменяет адрес осмысленным разделом, удерживая панель открытой.
 */
function EntityScreen({
  match,
  background,
}: {
  match: EntityRouteMatch;
  background: BackgroundLocation | null;
}) {
  const { t } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();
  const { entity, openEntity } = useContextPanel();

  const [loaded, setLoaded] = useState<EntityLoadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openedRef = useRef<string | null>(null);

  const id = match.id;
  const kind = match.kind as EntityLoaderKind;

  useEffect(() => {
    if (background) {
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setLoaded(null);
    ENTITY_LOADERS[kind](client, id)
      .then((value) => {
        if (active) {
          setLoaded(value);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setError(describeApiError(err, t).message);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [background, client, id, kind, t]);

  // Один эффект решает и открытие, и возврат: при смене сущности в том же
  // маршруте панель переоткрывается, при закрытии — навигация на фон.
  useEffect(() => {
    if (background) {
      if (openedRef.current !== id) {
        openedRef.current = id;
        openEntity(kind, id);
      }
      return;
    }
    if (!loaded) {
      return;
    }
    if (openedRef.current !== id) {
      openedRef.current = id;
      openEntity(kind, id);
      // Deep link: заменяем адрес осмысленным разделом, панель остаётся
      // открытой благодаря флагу в history state.
      navigate(fallbackPathFor(kind, loaded.projectId), {
        replace: true,
        state: {
          [ENTITY_KEEP_OPEN_STATE]: { kind: match.kind, id },
        },
      });
      return;
    }
    if (!entity || entity.kind !== match.kind || entity.id !== id) {
      navigate(fallbackPathFor(kind, loaded.projectId), { replace: true });
    }
  }, [background, entity, id, kind, loaded, match.kind, navigate, openEntity]);

  if (background) {
    // Исходный экран остаётся основным содержимым; карточка рисуется панелью.
    return null;
  }

  if (loading) {
    return <LoadingState label={t(ENTITY_LOADING_KEY[kind])} />;
  }

  if (!loaded) {
    return (
      <div className="stack">
        <ErrorState description={error ?? t('common.error')} />
        <div className="form-actions">
          <Button
            onClick={() =>
              navigate(kind === 'colleague' ? '/team' : '/projects')
            }
          >
            {kind === 'colleague' ? t('cp.backToTeam') : t('common.toProjects')}
          </Button>
        </div>
      </div>
    );
  }

  return <EntityFallbackScreen match={match} loaded={loaded} />;
}

/**
 * Основное содержимое: раздел по текущему адресу, а на адресуемом маршруте
 * сущности — запомненный исходный экран (он остаётся смонтированным, поэтому
 * фильтры, вкладка и прокрутка не теряются, CR-02).
 */
function ScreenContent() {
  const location = useLocation();
  const { entityBackground } = useContextPanel();
  const match = matchEntityRoute(location.pathname);
  const background = match ? entityBackground : null;

  return (
    <>
      {match && !background ? null : (
        <PageRoutes location={match ? background! : location} />
      )}
      {match ? (
        <EntityScreen
          match={match}
          background={background}
        />
      ) : null}
    </>
  );
}

function PageRoutes({
  location,
}: {
  location: { pathname: string; search: string };
}) {
  return (
    <Routes location={location}>
      <Route path="/" element={<GlobalOverview />} />
      <Route path="/my-work" element={<MyWork />} />
      <Route path="/projects" element={<Projects />} />
      <Route path="/projects/:projectId" element={<ProjectLayout />}>
        <Route index element={<ProjectIndexRedirect />} />
        <Route path="overview" element={<ProjectOverview />} />
        <Route path="strategy" element={<ProjectStrategy />} />
        <Route path="plan" element={<ProjectPlanTab />} />
        <Route path="board" element={<Board />} />
        <Route path="ideas" element={<ProjectIdeas />} />
        <Route path="knowledge" element={<ProjectKnowledgeTab />} />
        <Route path="pulse" element={<ProjectPulse />} />
        <Route path="discussions" element={<DiscussionsPage />} />
        <Route path="documents" element={<DocumentsPage />} />
        <Route path="team" element={<ProjectTeam />} />
        <Route path="statistics" element={<ProjectStatistics />} />
        <Route path="settings" element={<ProjectSettings />} />
      </Route>
      <Route path="/team" element={<Team />} />
      <Route path="/colleagues" element={<Navigate to="/team" replace />} />
      <Route path="/skills" element={<Skills />} />
      <Route path="/knowledge" element={<Knowledge />} />
      <Route path="/statistics" element={<GlobalStatistics />} />
      <Route path="/profile" element={<Profile />} />
      <Route path="/settings" element={<Settings />} />
      <Route
        path="/settings/models"
        element={<Navigate to="/settings?section=models" replace />}
      />
      {/* Old paths: meaningful redirects to the new information architecture. */}
      <Route path="/board" element={<Navigate to="/projects" replace />} />
      <Route path="/proposals" element={<Navigate to="/projects" replace />} />
      <Route path="/pulse" element={<Navigate to="/projects" replace />} />
      <Route
        path="/discussions"
        element={<Navigate to="/projects" replace />}
      />
      <Route
        path="/models"
        element={<Navigate to="/settings?section=models" replace />}
      />
      <Route
        path="/integrations"
        element={<Navigate to="/settings" replace />}
      />
      <Route path="/logs" element={<Logs />} />
      <Route path="/audit" element={<Navigate to="/logs?tab=audit" replace />} />
      <Route path="/login" element={<Navigate to="/projects" replace />} />
      <Route path="/setup" element={<Navigate to="/projects" replace />} />
      <Route path="*" element={<SectionUnavailable />} />
    </Routes>
  );
}

function AuthenticatedRoutes() {
  return (
    <EventStreamProvider>
      <AppShell>
        <ScreenContent />
      </AppShell>
    </EventStreamProvider>
  );
}

function Shell() {
  const { phase } = useAuth();
  const { t } = useI18n();
  const location = useLocation();

  // Invitations are accepted outside the authenticated layout so a guest can
  // open the link without seeing the rest of the application.
  if (location.pathname === '/invitations/accept') {
    return <InvitationRoutes />;
  }

  if (phase === 'loading') {
    return (
      <div className="auth-shell">
        <main className="auth-main">
          <p className="muted">{t('auth.loading')}</p>
        </main>
      </div>
    );
  }

  if (phase === 'unauthenticated') {
    return <GuestRoutes />;
  }

  return <AuthenticatedRoutes />;
}

function AppGate({ client }: { client?: AppTrekApiClient }) {
  const location = useLocation();
  if (
    import.meta.env.DEV &&
    (location.pathname === '/ui-kit' || location.pathname.startsWith('/ui-kit/'))
  ) {
    return (
      <Suspense fallback={null}>
        {UiKitDevApp ? <UiKitDevApp /> : null}
      </Suspense>
    );
  }
  return (
    <AuthProvider client={client}>
      <ToastProvider>
        <Shell />
      </ToastProvider>
    </AuthProvider>
  );
}

export function App({ client }: { client?: AppTrekApiClient }) {
  return <AppGate client={client} />;
}
