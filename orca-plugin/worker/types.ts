/** The slice of ORCA's worker host object this plugin uses. */
export interface WorkerHost {
  log(message: string): void;
  host: { call(name: string, params?: unknown): Promise<any>; has?(name: string): boolean };
  panels: {
    handle(name: string, fn: (input: unknown, ctx: { panel?: string; signal?: AbortSignal }) => Promise<unknown>): void;
    post(name: string, payload: unknown): void;
  };
}

export type Role = "owner" | "admin" | "member" | "viewer";

export interface WorkspaceRef {
  id: string;
  name: string;
  role: string;
}

export interface Me {
  user: { id: string; email: string; display_name: string; avatar?: string | null };
  workspaces: WorkspaceRef[];
  dashboard_url?: string | null;
}

export interface Session {
  signedIn: boolean;
  /** The signed-in user, so the panel can tell which messages and mentions are theirs. */
  me: { id: string; displayName: string; avatar?: string | null } | null;
  role: Role | null;
  workspaces: WorkspaceRef[];
  workspaceId: string | null;
  previewManager: boolean;
  keyring: "os-keyring" | "memory-only";
  /** Origin of the separate Web Dashboard if announced by /auth/me, else null. */
  dashboardUrl: string | null;
  /** Where to sign in: the fixed local backend, the remembered hosted one, and the one in use now. */
  servers: { local: string; hosted: string | null; current: string | null };
}

