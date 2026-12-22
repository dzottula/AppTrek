import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  apiClient,
  sessionEnded,
  setCsrfToken,
  type AppTrekApiClient,
} from '../api/client';
import type {
  InvitationAcceptRequest,
  InvitationAcceptResult,
  InvitationAcceptTotpRequest,
  LoginSuccess,
  LoginTotpRequest,
  MeResponse,
} from '../api/types';

export type AuthPhase = 'loading' | 'unauthenticated' | 'authenticated';
export type LogoutStatus = 'idle' | 'unavailable' | 'expired' | 'confirmed' | 'unconfirmed';

interface AuthContextValue {
  client: AppTrekApiClient;
  phase: AuthPhase;
  session: MeResponse | null;
  logoutStatus: LogoutStatus;
  login: (email: string, password: string) => Promise<
    | { totp_required: true; challenge_id: string }
    | { totp_required: false }
  >;
  loginTotp: (challengeId: string, code: string) => Promise<void>;
  acceptInvitation: (
    invitationId: string,
    body: InvitationAcceptRequest,
  ) => Promise<InvitationAcceptResult>;
  acceptInvitationTotp: (
    invitationId: string,
    body: InvitationAcceptTotpRequest,
  ) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function loginRequest(totp: LoginTotpRequest) {
  return { challenge_id: totp.challenge_id, code: totp.code };
}

export function AuthProvider({
  children,
  client = apiClient,
}: {
  children: ReactNode;
  client?: AppTrekApiClient;
}) {
  const [phase, setPhase] = useState<AuthPhase>('loading');
  const [session, setSession] = useState<MeResponse | null>(null);
  const [logoutStatus, setLogoutStatus] = useState<LogoutStatus>('idle');
  const generation = useRef(0);
  const logoutSession = useRef<string | null>(null);

  const nextGeneration = useCallback(() => {
    generation.current += 1;
    return generation.current;
  }, []);

  function rememberSession(known: boolean) {
    try {
      if (known) localStorage.setItem('apptrek.hadSession', '1');
      else localStorage.removeItem('apptrek.hadSession');
    } catch { /* Storage is optional. */ }
  }

  const adoptSession = useCallback((me: MeResponse) => {
    if (typeof me.csrf_token === 'string' && me.csrf_token) {
      setCsrfToken(me.csrf_token);
    }
    rememberSession(true);
    setSession(me);
    setPhase('authenticated');
    setLogoutStatus('idle');
  }, []);

  const expire = useCallback(() => {
    nextGeneration();
    // Keep the non-identifying hint across reloads until explicit logout.
    setCsrfToken(null);
    setSession(null);
    setPhase('unauthenticated');
    setLogoutStatus('expired');
  }, [nextGeneration]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    let pending = false;
    const ended = () => {
      if (active) expire();
    };
    const check = async () => {
      if (pending || document.hidden) return;
      const attempt = generation.current;
      pending = true;
      try {
        const current = await client.getMe();
        if (generation.current === attempt && current.csrf_token && session.csrf_token &&
            current.csrf_token !== session.csrf_token) ended();
      } catch (error) {
        if (generation.current === attempt && sessionEnded(error)) ended();
      } finally {
        pending = false;
      }
    };
    const timer = window.setInterval(check, 60000);
    window.addEventListener('apptrek:session-ended', ended);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('apptrek:session-ended', ended);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [client, session, expire]);

  const refresh = useCallback(async () => {
    const attempt = nextGeneration();
    try {
      const me = await client.getMe();
      if (generation.current !== attempt) {
        return;
      }
      adoptSession(me);
    } catch (error) {
      if (generation.current === attempt && sessionEnded(error)) expire();
    }
  }, [client, adoptSession, nextGeneration, expire]);

  useEffect(() => {
    let active = true;
    const attempt = nextGeneration();
    client
      .getMe()
      .then((me) => {
        if (!active || generation.current !== attempt) {
          return;
        }
        adoptSession(me);
      })
      .catch((error) => {
        if (!active || generation.current !== attempt) {
          return;
        }
        if (sessionEnded(error)) {
          try {
            if (localStorage.getItem('apptrek.hadSession')) return expire();
          } catch { /* No prior session hint. */ }
        } else {
          setLogoutStatus('unavailable');
        }
        setSession(null);
        setPhase('unauthenticated');
      });
    return () => {
      active = false;
    };
  }, [client, adoptSession, nextGeneration, expire]);

  const applyLogin = useCallback(
    (result: LoginSuccess) => {
      const attempt = nextGeneration();
      rememberSession(true);
      setCsrfToken(result.csrf_token);
      setSession({
        participant: result.participant,
        auth: 'session',
        csrf_token: result.csrf_token,
        totp_enabled: false,
        memberships: [],
      });
      setPhase('authenticated');
      setLogoutStatus('idle');
      client
        .getMe()
        .then((me) => {
          if (generation.current !== attempt) {
            return;
          }
          adoptSession(me);
        })
        .catch((error) => {
          if (generation.current === attempt && sessionEnded(error)) expire();
        });
    },
    [client, adoptSession, nextGeneration, expire],
  );

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await client.login({ email, password });
      if (result.totp_required) {
        return { totp_required: true as const, challenge_id: result.challenge_id };
      }
      applyLogin(result);
      return { totp_required: false as const };
    },
    [client, applyLogin],
  );

  const loginTotp = useCallback(
    async (challengeId: string, code: string) => {
      const result = await client.loginTotp(
        loginRequest({ challenge_id: challengeId, code }),
      );
      applyLogin(result);
    },
    [client, applyLogin],
  );

  const acceptInvitation = useCallback(
    async (invitationId: string, body: InvitationAcceptRequest) => {
      const result = await client.acceptInvitation(invitationId, body);
      if (!result.totp_required) {
        applyLogin({
          totp_required: false,
          csrf_token: result.csrf_token,
          participant: result.participant,
        });
      }
      return result;
    },
    [client, applyLogin],
  );

  const acceptInvitationTotp = useCallback(
    async (invitationId: string, body: InvitationAcceptTotpRequest) => {
      const result = await client.acceptInvitationTotp(invitationId, body);
      applyLogin({
        totp_required: false,
        csrf_token: result.csrf_token,
        participant: result.participant,
      });
    },
    [client, applyLogin],
  );

  const logout = useCallback(async () => {
    // Any in-flight getMe from the previous session must not win the race.
    const attempt = nextGeneration();
    let confirmed = true;
    try {
      if (session) {
        logoutSession.current = session.session_id ?? null;
      } else if (logoutStatus === 'unconfirmed') {
        // Reacquire CSRF only for the session whose logout failed.
        const current = await client.getMe();
        if (generation.current !== attempt) return;
        if ((current.session_id ?? null) !== logoutSession.current) return;
        setCsrfToken(current.csrf_token ?? null);
      }
      await client.logout();
    } catch (error) {
      confirmed = sessionEnded(error);
    }
    if (generation.current !== attempt) return;
    if (confirmed) logoutSession.current = null;
    rememberSession(false);
    setCsrfToken(null);
    setSession(null);
    setPhase('unauthenticated');
    setLogoutStatus(confirmed ? 'confirmed' : 'unconfirmed');
  }, [client, nextGeneration, session, logoutStatus]);

  const value = useMemo<AuthContextValue>(
    () => ({
      client,
      phase,
      session,
      logoutStatus,
      login,
      loginTotp,
      acceptInvitation,
      acceptInvitationTotp,
      logout,
      refresh,
    }),
    [
      client,
      phase,
      session,
      logoutStatus,
      login,
      loginTotp,
      acceptInvitation,
      acceptInvitationTotp,
      logout,
      refresh,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export function useApiClient(): AppTrekApiClient {
  return useAuth().client;
}
