import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { clearResourceCache } from "../hooks/resourceCache";
import { api, refreshSession, setAuthLostHandler, tokenStore } from "../services/api";
import { isMock } from "../services/endpoints";
import type { Me } from "../types/api";

type Status = "loading" | "authenticated" | "anonymous";

interface AuthValue {
  status: Status;
  me: Me | null;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string, displayName: string, inviteCode?: string, workspaceInviteToken?: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Changes the password; other devices are signed out and this session keeps going on new tokens. */
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  /** Signs every device out, clears local auth and caches, and returns to the login screen. */
  logoutAll: () => Promise<void>;
  reloadMe: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [me, setMe] = useState<Me | null>(null);

  const loadMe = useCallback(async () => {
    setMe(await api.me());
    setStatus("authenticated");
  }, []);

  useEffect(() => {
    setAuthLostHandler(() => {
      clearResourceCache();
      setMe(null);
      setStatus("anonymous");
    });
    let cancelled = false;
    (async () => {
      if (isMock) {
        const data = await api.me();
        if (!cancelled) {
          setMe(data);
          setStatus("authenticated");
        }
        return;
      }
      if (!tokenStore.refresh || !(await refreshSession())) {
        if (!cancelled) setStatus("anonymous");
        return;
      }
      try {
        const data = await api.me();
        if (!cancelled) {
          setMe(data);
          setStatus("authenticated");
        }
      } catch {
        if (!cancelled) setStatus("anonymous");
      }
    })();
    return () => {
      cancelled = true;
      setAuthLostHandler(null);
    };
  }, []);

  const value = useMemo<AuthValue>(
    () => ({
      status,
      me,
      login: async (email, password) => {
        clearResourceCache();
        tokenStore.set(await api.login(email, password));
        await loadMe();
      },
      signup: async (email, password, displayName, inviteCode, workspaceInviteToken) => {
        clearResourceCache();
        await api.signup(email, password, displayName, inviteCode, workspaceInviteToken);
        tokenStore.set(await api.login(email, password));
        await loadMe();
      },
      logout: async () => {
        const refresh = tokenStore.refresh;
        if (refresh) await api.logout(refresh).catch(() => undefined);
        tokenStore.set(null);
        clearResourceCache();
        setMe(null);
        setStatus("anonymous");
      },
      changePassword: async (currentPassword, newPassword) => {
        // The server revoked the old tokens, so adopt the new pair immediately.
        tokenStore.set(await api.changePassword(currentPassword, newPassword));
      },
      logoutAll: async () => {
        await api.logoutAll();
        tokenStore.set(null);
        clearResourceCache();
        setMe(null);
        setStatus("anonymous");
      },
      reloadMe: loadMe,
    }),
    [status, me, loadMe],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
