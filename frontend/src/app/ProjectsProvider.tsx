import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { describeApiError } from '../api/errors';
import type { Project } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';

interface ProjectsContextValue {
  projects: Project[];
  loading: boolean;
  /** Honest error text when the API call failed; empty while fine. */
  error: string | null;
  reload: () => void;
}

const ProjectsContext = createContext<ProjectsContextValue | null>(null);

export function ProjectsProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const client = useApiClient();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const loaded = await client.listProjects();
      setProjects(loaded);
      setError(null);
    } catch (err) {
      setProjects([]);
      setError(describeApiError(err, t).message);
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const value = useMemo<ProjectsContextValue>(
    () => ({ projects, loading, error, reload: () => void load() }),
    [projects, loading, error, load],
  );

  return (
    <ProjectsContext.Provider value={value}>{children}</ProjectsContext.Provider>
  );
}

export function useProjects(): ProjectsContextValue {
  const context = useContext(ProjectsContext);
  if (!context) {
    throw new Error('useProjects must be used within a ProjectsProvider');
  }
  return context;
}
