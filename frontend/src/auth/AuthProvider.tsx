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
export type LogoutStatus = 'idle' | 'confirmed' | 'unconfirmed';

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

  const nextGeneration = useCallback(() => {
    generation.current += 1;
    return generation.current;
  }, []);

  const adoptSession = useCallback((me: MeResponse) => {
    if (typeof me.csrf_token === 'string' && me.csrf_token) {
      setCsrfToken(me.csrf_token);
    }
    setSession(me);
    setPhase('authenticated');
    setLogoutStatus('idle');
  }, []);

  const refresh = useCallback(async () => {
    const attempt = nextGeneration();
    try {
      const me = await client.getMe();
      if (generation.current !== attempt) {
        return;
      }
      adoptSession(me);
    } catch {
      if (generation.current !== attempt) {
        return;
      }
      setSession(null);
      setPhase('unauthenticated');
    }
  }, [client, adoptSession, nextGeneration]);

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
      .catch(() => {
        if (!active || generation.current !== attempt) {
          return;
        }
        setSession(null);
        setPhase('unauthenticated');
      });
    return () => {
      active = false;
    };
  }, [client, adoptSession, nextGeneration]);

  const applyLogin = useCallback(
    (result: LoginSuccess) => {
      const attempt = nextGeneration();
      setCsrfToken(result.csrf_token);
      setSession({
        participant: result.participant,
        auth: 'session',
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
        .catch(() => {
          // The session is already usable; enrichment is best-effort.
        });
    },
    [client, adoptSession, nextGeneration],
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
    nextGeneration();
    let confirmed = true;
    try {
      await client.logout();
    } catch {
      // The server could not confirm revocation; report it honestly.
      confirmed = false;
    }
    setCsrfToken(null);
    setSession(null);
    setPhase('unauthenticated');
    setLogoutStatus(confirmed ? 'confirmed' : 'unconfirmed');
  }, [client, nextGeneration]);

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
