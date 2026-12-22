import { useCallback, useEffect, useRef, useState } from "react";
import { PanelError, panelClient, toPanelError, type Session } from "./client";

export interface SessionApi {
  session: Session | null;
  /** Set when the worker could not be asked (not when the user is merely signed out). */
  error: PanelError | null;
  loading: boolean;
  refresh: () => Promise<void>;
  signIn: (input: { email: string; password: string; serverUrl?: string }) => Promise<void>;
  signUp: (input: { email: string; password: string; displayName: string; inviteCode?: string; serverUrl?: string }) => Promise<void>;
  joinInvite: (input: {
    token: string;
    mode: "signup" | "login" | "accept";
    serverUrl?: string;
    email?: string;
    password?: string;
    displayName?: string;
  }) => Promise<void>;
  signOut: () => Promise<void>;
  /** Signs every device out (the worker clears its tokens and keyring) and applies the signed-out session. */
  signOutAll: () => Promise<void>;
  selectWorkspace: (workspaceId: string) => Promise<void>;
  setPreview: (on: boolean) => Promise<void>;
  updateProfile: (input: { avatar?: string | null; displayName?: string }) => Promise<void>;
}

export function useSession(): SessionApi {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<PanelError | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const s = await panelClient.request<Session>("cb.session");
      if (mine !== seq.current) return;
      setSession(s);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(toPanelError(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const apply = (s: Session) => {
    seq.current++; // a slower, older cb.session answer must not overwrite this one
    setSession(s);
    setError(null);
  };

  const signIn = useCallback<SessionApi["signIn"]>(async (input) => {
    apply(await panelClient.request<Session>("cb.login", input));
  }, []);
  const signUp = useCallback<SessionApi["signUp"]>(async (input) => {
    apply(await panelClient.request<Session>("cb.signup", input));
  }, []);
  const joinInvite = useCallback<SessionApi["joinInvite"]>(async (input) => {
    apply(await panelClient.request<Session>("cb.joinInvite", input));
  }, []);
  const signOut = useCallback(async () => {
    apply(await panelClient.request<Session>("cb.logout"));
  }, []);
  const signOutAll = useCallback(async () => {
    apply(await panelClient.request<Session>("cb.logoutAll"));
  }, []);
  const selectWorkspace = useCallback(async (workspaceId: string) => {
    apply(await panelClient.request<Session>("cb.setWorkspace", { workspaceId }));
  }, []);
  const setPreview = useCallback(async (on: boolean) => {
    apply(await panelClient.request<Session>("cb.setPreview", { on }));
  }, []);
  const updateProfile = useCallback<SessionApi["updateProfile"]>(async (input) => {
    apply(await panelClient.request<Session>("cb.updateProfile", input));
  }, []);

  return { session, error, loading, refresh, signIn, signUp, joinInvite, signOut, signOutAll, selectWorkspace, setPreview, updateProfile };
}
