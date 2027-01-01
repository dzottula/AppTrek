import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Link, useLocation } from 'react-router-dom';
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
  cx,
  IconLanguage,
  IconMenu,
  IconOverview,
  IconPlus,
  IconProjects,
  IconTasks,
  IconTheme,
} from '../shared/ui';
import { DASHA_PORTRAIT } from '../shared/ui/portraits';
import {
  Alert,
  Avatar,
  Breadcrumbs,
  Button,
  IconButton,
  NavItem,
  NavSection,
  StatusIndicator,
  type BreadcrumbItem,
} from '../shared/ds';
import { BrandLogo } from '../shared/ui';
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
  { to: '/', labelKey: 'nav.home', end: true, icon: <IconOverview size={16} /> },
  {
    to: '/my-work',
    labelKey: 'nav.myWork',
    end: false,
    icon: <IconTasks size={16} />,
  },
  {
    to: '/projects',
    labelKey: 'nav.projects',
    end: true,
    icon: <IconProjects size={16} />,
  },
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

function statusTone(status: StreamStatus): 'online' | 'pending' | 'offline' {
  if (status === 'online') {
    return 'online';
  }
  if (status === 'connecting' || status === 'reconnecting') {
    return 'pending';
  }
  return 'offline';
}

function isTopItemActive(pathname: string, to: string, end: boolean): boolean {
  if (end) {
    return pathname === to;
  }
  return pathname === to || pathname.startsWith(`${to}/`);
}

function useBreadcrumbs(): { items: BreadcrumbItem[] } {
  const { t } = useI18n();
  const { projects } = useProjects();
  const { pathname } = useLocation();
  const { projectId, section } = resolveProjectSection(pathname);

  if (projectId) {
    const project = projects.find((entry) => entry.id === projectId);
    const sectionLabelKey = section ? PROJECT_SECTION_LABELS[section] : undefined;
    return {
      items: [
        {
          label: project?.name ?? projectId,
          to: `/projects/${projectId}/overview`,
        },
        { label: t(sectionLabelKey ?? 'nav.projectOverview') },
      ],
    };
  }

  const match = GLOBAL_SECTIONS.find((entry) => entry.pattern.test(pathname));
  return {
    items: [
      { label: t('app.name'), to: '/' },
      { label: match ? t(match.labelKey) : t('app.name') },
    ],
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
    <Alert tone="warning" title={t('stop.banner')} className="ds-shell-stop">
      {stopReason ? `${t('stop.bannerReason')}: ${stopReason}` : undefined}
    </Alert>
  );
}

function DashaButton() {
  const { t } = useI18n();
  const { chatOpen, entity, openChat, closeChat } = useContextPanel();
  const chatVisible = chatOpen && !entity;

  return (
    <Button
      variant="secondary"
      className="ds-shell-dasha"
      onClick={() => (chatVisible ? closeChat() : openChat())}
      aria-label={t('shell.openDasha')}
      title={t('shell.openDasha')}
      aria-expanded={chatVisible}
      icon={<Avatar name={t('shell.dasha')} size={24} portrait={DASHA_PORTRAIT} />}
    >
      <span aria-hidden="true">{t('shell.dasha')}</span>
    </Button>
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
    <div className="ds-shell-projects" data-testid="sidebar-projects">
      <NavSection
        title={t('shell.projectsLabel')}
        action={
          <Link
            className="ds-icon-btn ds-icon-btn--ghost ds-icon-btn--sm"
            to="/projects?create=1"
            onClick={props.onNavigate}
            aria-label={t('projects.new')}
            title={t('projects.new')}
          >
            <IconPlus size={14} />
          </Link>
        }
      >
        <nav
          aria-label={t('shell.projectsList')}
          className="ds-shell-project-list"
        >
          {active.map((project) => (
            <NavItem
              key={project.id}
              to={`/projects/${project.id}`}
              icon={
                <span className="ds-nav-initial" aria-hidden="true">
                  {project.name.slice(0, 1).toUpperCase()}
                </span>
              }
              label={project.name}
              title={project.name}
              active={project.id === props.projectId}
              onClick={props.onNavigate}
            />
          ))}
        </nav>
        <NavItem
          className="ds-shell-archive-link"
          to="/projects?filter=archive"
          label={t('shell.projectsArchive')}
          onClick={props.onNavigate}
        />
      </NavSection>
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
  const { pathname } = useLocation();

  return (
    <aside
      id="app-sidebar"
      className={cx('ds-shell-side', props.open && 'is-open')}
    >
      <div className="ds-shell-brand">
        <BrandLogo variant="horizontal" className="ds-shell-brand-full" />
        <BrandLogo variant="mark" className="ds-shell-brand-mark" />
      </div>
      <nav aria-label={t('nav.primary')} className="ds-shell-nav">
        <NavSection title={t('shell.globalSection')}>
          {TOP_ITEMS.map((item) => (
            <NavItem
              key={item.to}
              to={item.to}
              icon={item.icon}
              label={t(item.labelKey)}
              active={isTopItemActive(pathname, item.to, item.end)}
              onClick={props.onNavigate}
            />
          ))}
        </NavSection>
      </nav>
      {props.projectId ? (
        <SidebarProjects
          projectId={props.projectId}
          onNavigate={props.onNavigate}
        />
      ) : null}
      {error ? (
        <Alert tone="warning">
          {t('shell.projectsError')} {error}
        </Alert>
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
  const { items: crumbs } = useBreadcrumbs();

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
    'ds-shell',
    chatDocked && 'is-chat-docked',
    chatDocked && expanded && !entity && 'is-chat-expanded',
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
          className={cx('ds-shell-overlay', sideOpen && 'is-open')}
          onClick={() => setSideOpen(false)}
          aria-hidden="true"
        />
        <div className="ds-shell-main">
          <header className="ds-shell-top">
            <div className="ds-shell-top-left">
              <IconButton
                className="ds-shell-menu-toggle"
                label={sideOpen ? t('shell.closeMenu') : t('shell.menu')}
                aria-expanded={sideOpen}
                aria-controls="app-sidebar"
                onClick={() => setSideOpen((value) => !value)}
              >
                <IconMenu size={17} />
              </IconButton>
              <span className="ds-shell-top-brand">
                <BrandLogo variant="mark" />
              </span>
              <Breadcrumbs
                items={crumbs}
                ariaLabel={t('shell.breadcrumbs')}
                className="ds-shell-crumbs"
              />
            </div>
            <div className="ds-shell-controls">
              <StatusIndicator
                tone={statusTone(status)}
                label={t(statusKey(status))}
                title={t(statusKey(status))}
                className="ds-shell-status"
              />
              <IconButton
                className="ds-shell-icon-text"
                label={t('topbar.languageToggle')}
                onClick={toggleLang}
              >
                <IconLanguage size={16} />
                <span aria-hidden="true">{lang.toUpperCase()}</span>
              </IconButton>
              <IconButton label={t('topbar.themeToggle')} onClick={toggleTheme}>
                <IconTheme size={16} />
              </IconButton>
              <DashaButton />
            </div>
          </header>
          <main className="ds-shell-content">
            {flashKey ? <Alert tone="info">{t(flashKey)}</Alert> : null}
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
