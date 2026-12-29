import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { NavLink, Link, useLocation } from 'react-router-dom';
import { describeApiError } from '../api/errors';
import { useApiClient, useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import {
  useAppEvent,
  useEventStream,
  type StreamStatus,
} from '../realtime/EventStreamProvider';
import { useTheme } from '../theme/ThemeProvider';
import {
  Avatar,
  BrandLogo,
  IconButton,
  IconPlus,
  cx,
  IconLanguage,
  IconMenu,
  IconTheme,
} from '../shared/ui';
import { DASHA_PORTRAIT } from '../shared/ui/portraits';
import { ProfileMenu } from './ProfileMenu';
import { resolveProjectSection } from './ProjectPicker';
import { ProjectsProvider, useProjects } from './ProjectsProvider';
import { ChatDock, ContextDrawer } from './context/ContextPanel';
import {
  ContextPanelProvider,
  useContextPanel,
} from './context/ContextPanelProvider';
import {
  PROJECT_RECENCY_KEY,
  SELECTED_PROJECT_KEY,
  readStoredString,
  readStringArray,
  removeStoredItem,
  writeStoredString,
  writeStringArray,
} from './storage';

const TOP_ITEMS = [
  { to: '/', labelKey: 'nav.home', end: true },
  { to: '/my-work', labelKey: 'nav.myWork', end: false },
  { to: '/projects', labelKey: 'nav.projects', end: true },
] as const;

/** Подписи маршрутов проекта для хлебных крошек (PRJ-01.2: 8 вкладок + старые адреса). */
const PROJECT_SECTION_LABELS: Record<string, TranslationKey> = {
  overview: 'nav.projectOverview',
  strategy: 'projectTab.strategy',
  plan: 'projectTab.plan',
  board: 'nav.board',
  knowledge: 'projectTab.knowledge',
  documents: 'nav.documents',
  pulse: 'nav.pulse',
  discussions: 'nav.discussions',
  team: 'nav.projectTeam',
  statistics: 'nav.statistics',
  settings: 'nav.projectSettings',
};

const GLOBAL_SECTIONS: Array<{ pattern: RegExp; labelKey: TranslationKey }> = [
  { pattern: /^\/tasks\//, labelKey: 'entity.task' },
  { pattern: /^\/discussions\//, labelKey: 'nav.discussions' },
  { pattern: /^\/documents\//, labelKey: 'nav.documents' },
  { pattern: /^\/my-work/, labelKey: 'nav.myWork' },
  { pattern: /^\/projects/, labelKey: 'nav.projects' },
  { pattern: /^\/team/, labelKey: 'nav.team' },
  // /colleagues/:id открывает коллегу поверх страницы «Команда».
  { pattern: /^\/colleagues\/.+/, labelKey: 'nav.team' },
  { pattern: /^\/colleagues/, labelKey: 'nav.team' },
  { pattern: /^\/skills/, labelKey: 'nav.skills' },
  { pattern: /^\/knowledge/, labelKey: 'nav.knowledge' },
  { pattern: /^\/statistics/, labelKey: 'nav.globalStatistics' },
  { pattern: /^\/profile/, labelKey: 'nav.profile' },
  // /settings и /settings/models — один раздел «Настройки» (группа внутри).
  { pattern: /^\/logs/, labelKey: 'nav.logs' },
  { pattern: /^\/settings/, labelKey: 'nav.settings' },
  { pattern: /^\/$/, labelKey: 'nav.home' },
];

const FLASH_KEYS: Record<string, TranslationKey> = {
  'invite.joined': 'invite.joined',
};

function statusKey(status: StreamStatus) {
  if (status === 'online') {
    return 'realtime.online' as const;
  }
  if (status === 'connecting') {
    return 'realtime.connecting' as const;
  }
  if (status === 'reconnecting') {
    return 'realtime.reconnecting' as const;
  }
  return 'realtime.offline' as const;
}

function useBreadcrumbs(): { rootLabel: string; sectionLabel: string } {
  const { t } = useI18n();
  const { projects } = useProjects();
  const { pathname } = useLocation();
  const { projectId, section } = resolveProjectSection(pathname);

  if (projectId) {
    const project = projects.find((entry) => entry.id === projectId);
    const sectionLabelKey = section ? PROJECT_SECTION_LABELS[section] : undefined;
    return {
      rootLabel: project?.name ?? projectId,
      sectionLabel: t(sectionLabelKey ?? 'nav.projectOverview'),
    };
  }

  const match = GLOBAL_SECTIONS.find((entry) => entry.pattern.test(pathname));
  return {
    rootLabel: t('app.name'),
    sectionLabel: match ? t(match.labelKey) : t('app.name'),
  };
}

function StopBanner() {
  const { t } = useI18n();
  const client = useApiClient();
  const { session } = useAuth();
  const [installationStopped, setInstallationStopped] = useState(false);
  const [stopReason, setStopReason] = useState<string | null>(null);

  const admin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );

  const loadStopState = useCallback(async () => {
    if (!admin) {
      setInstallationStopped(false);
      setStopReason(null);
      return;
    }
    try {
      const state = await client.getStopState();
      setInstallationStopped(state.installation.stopped);
      setStopReason(state.installation.reason);
    } catch (err) {
      setStopReason(describeApiError(err, t).message);
    }
  }, [admin, client, t]);

  useEffect(() => {
    void loadStopState();
  }, [loadStopState]);

  useAppEvent(
    () => void loadStopState(),
    (event) => event.type === 'admin.stopped' || event.type === 'admin.resumed',
  );

  if (!installationStopped) {
    return null;
  }

  return (
    <div className="notice stop-banner" role="status">
      <strong>{t('stop.banner')}</strong>
      {stopReason ? (
        <span>
          {' '}
          {t('stop.bannerReason')}: {stopReason}
        </span>
      ) : null}
    </div>
  );
}

function DashaButton() {
  const { t } = useI18n();
  const { chatOpen, entity, openChat, closeChat } = useContextPanel();
  const chatVisible = chatOpen && !entity;

  return (
    <button
      type="button"
      className="icon-button dasha-btn"
      onClick={() => (chatVisible ? closeChat() : openChat())}
      aria-label={t('shell.openDasha')}
      title={t('shell.openDasha')}
      aria-expanded={chatVisible}
    >
      <Avatar name={t('shell.dasha')} size={30} portrait={DASHA_PORTRAIT} />
      <span aria-hidden="true">{t('shell.dasha')}</span>
    </button>
  );
}

function SidebarProjects(props: {
  projectId: string | null;
  onNavigate: () => void;
}) {
  const { t } = useI18n();
  const { projects } = useProjects();
  const active = projects.filter((project) => !project.archived);

  return (
    <div className="side-projects" data-testid="sidebar-projects">
      <div className="side-label row between">
        <span>{t('shell.projectsLabel')}</span>
        <Link
          className="icon-button side-add"
          to="/projects?create=1"
          onClick={props.onNavigate}
          aria-label={t('projects.new')}
          title={t('projects.new')}
        >
          <IconPlus size={14} />
        </Link>
      </div>
      <nav aria-label={t('shell.projectsList')}>
        {active.map((project) => (
          <NavLink
            key={project.id}
            to={`/projects/${project.id}`}
            end
            onClick={props.onNavigate}
            className={({ isActive }) =>
              cx(
                'nav project-link',
                (isActive || project.id === props.projectId) && 'active',
              )
            }
            title={project.name}
          >
            <span className="project-initial" aria-hidden="true">
              {project.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="grow">{project.name}</span>
          </NavLink>
        ))}
      </nav>
      <Link
        className="nav project-archive"
        to="/projects?filter=archive"
        onClick={props.onNavigate}
      >
        {t('shell.projectsArchive')}
      </Link>
    </div>
  );
}

function Sidebar(props: {
  projectId: string | null;
  open: boolean;
  onNavigate: () => void;
}) {
  const { t } = useI18n();
  const { error } = useProjects();

  return (
    <aside
      id="app-sidebar"
      className={cx('side', props.open && 'open')}
    >
      <div className="brand">
        <BrandLogo variant="horizontal" className="brand-full" />
        <BrandLogo variant="mark" className="brand-compact" />
      </div>
      <nav aria-label={t('nav.primary')}>
        {TOP_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            onClick={props.onNavigate}
            className={({ isActive }) => cx('nav', isActive && 'active')}
          >
            {t(item.labelKey)}
          </NavLink>
        ))}
      </nav>
      {props.projectId ? (
        <SidebarProjects
          projectId={props.projectId}
          onNavigate={props.onNavigate}
        />
      ) : null}
      {error ? (
        <div className="alert-banner" role="alert">
          {t('shell.projectsError')} {error}
        </div>
      ) : null}
      <ProfileMenu />
    </aside>
  );
}

function ShellFrame({ children }: { children: ReactNode }) {
  const { t, lang, toggleLang } = useI18n();
  const { toggleTheme } = useTheme();
  const { status } = useEventStream();
  const location = useLocation();
  const { projectId: pathProjectId } = resolveProjectSection(location.pathname);
  const { projects, loading: projectsLoading } = useProjects();
  const { chatOpen, chatPinned, entity, expanded } = useContextPanel();
  const { rootLabel, sectionLabel } = useBreadcrumbs();

  const [sideOpen, setSideOpen] = useState(false);

  // Выбранный проект оболочки живёт отдельно от адреса (CR-02): проектный
  // переключатель и разделы видны и на глобальных страницах, и на адресуемых
  // карточках сущностей.
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    () => readStoredString(SELECTED_PROJECT_KEY),
  );
  const selectedRef = useRef(selectedProjectId);
  selectedRef.current = selectedProjectId;

  // Проект из адреса определяет выбор и сохраняется им.
  useEffect(() => {
    if (!pathProjectId) {
      return;
    }
    setSelectedProjectId(pathProjectId);
    writeStoredString(SELECTED_PROJECT_KEY, pathProjectId);
  }, [pathProjectId]);

  // Восстановленный выбор проверяется по списку доступных проектов: проект,
  // который больше не виден, молча сбрасывается.
  useEffect(() => {
    if (projectsLoading) {
      return;
    }
    const current = selectedRef.current;
    if (current && !projects.some((project) => project.id === current)) {
      setSelectedProjectId(null);
      removeStoredItem(SELECTED_PROJECT_KEY);
    }
  }, [projects, projectsLoading]);

  const sidebarProjectId = pathProjectId ?? selectedProjectId;

  useEffect(() => {
    setSideOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!sideOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSideOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [sideOpen]);

  // Last used projects feed the "recent first" order of the project picker.
  useEffect(() => {
    if (!pathProjectId) {
      return;
    }
    const current = readStringArray(PROJECT_RECENCY_KEY);
    const next = [pathProjectId, ...current.filter((id) => id !== pathProjectId)];
    writeStringArray(PROJECT_RECENCY_KEY, next.slice(0, 50));
  }, [pathProjectId]);

  const flash = (location.state as { flash?: string } | null)?.flash;
  const flashKey = flash ? FLASH_KEYS[flash] : undefined;

  const chatDocked = chatOpen && chatPinned;
  const shellClass = cx(
    'shell',
    chatDocked && 'chat-docked',
    chatDocked && expanded && !entity && 'chat-expanded',
  );

  return (
    <>
      <div className={shellClass}>
        <Sidebar
          projectId={sidebarProjectId}
          open={sideOpen}
          onNavigate={() => setSideOpen(false)}
        />
        <div
          className={cx('overlay', sideOpen && 'open')}
          onClick={() => setSideOpen(false)}
          aria-hidden="true"
        />
        <div className="main">
          <header className="top">
            <div className="row grow">
              <IconButton
                className="side-toggle"
                label={sideOpen ? t('shell.closeMenu') : t('shell.menu')}
                aria-expanded={sideOpen}
                aria-controls="app-sidebar"
                onClick={() => setSideOpen((value) => !value)}
              >
                <IconMenu size={17} />
              </IconButton>
              <span className="top-brand">
                <BrandLogo variant="mark" />
              </span>
              <div className="crumbs">
                <span className="crumb">{rootLabel}</span>
                <span className="sep" aria-hidden="true">
                  /
                </span>
                <span className="crumb current">{sectionLabel}</span>
              </div>
            </div>
            <div className="controls">
              <span
                className={`stream-status stream-${status}`}
                role="status"
                aria-label={t(statusKey(status))}
                title={t(statusKey(status))}
              >
                <span className="stream-dot" aria-hidden="true" />
                <span className="stream-label">{t(statusKey(status))}</span>
              </span>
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
              <DashaButton />
            </div>
          </header>
          <main className="content">
            {flashKey ? (
              <div className="notice" role="status">
                {t(flashKey)}
              </div>
            ) : null}
            <StopBanner />
            {children}
          </main>
        </div>
        <ChatDock />
      </div>
      <ContextDrawer />
    </>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <ProjectsProvider>
      <ContextPanelProvider>
        <ShellFrame>{children}</ShellFrame>
      </ContextPanelProvider>
    </ProjectsProvider>
  );
}
