/**
 * The panel's only way out. It calls the plugin worker through ORCA's `window.orca.plugin`; it never
 * sees a token and has no network (the plugin frame blocks it). Do not import services/api.ts here.
 */

export interface WorkspaceRef {
  id: string;
  name: string;
  role: string;
}

/** What `cb.session` answers (mirrors orca-plugin/worker/types.ts). */
export interface Session {
  signedIn: boolean;
  role: "owner" | "admin" | "member" | "viewer" | null;
  workspaces: WorkspaceRef[];
  workspaceId: string | null;
  previewManager: boolean;
  keyring: "os-keyring" | "memory-only";
  /** The signed-in user, so chat knows which messages and mentions are theirs. */
  me?: { id: string; displayName: string; avatar?: string | null } | null;
  /** Origin of the separate Web Dashboard if announced by /auth/me, else null. */
  dashboardUrl?: string | null;
  /** Where to sign in: the fixed local backend, the remembered hosted one, and the one in use now. */
  servers?: { local: string; hosted: string | null; current: string | null };
}

export class PanelError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "PanelError";
  }
}

export const REQUEST_TIMEOUT_MS = 15_000;

interface OrcaSubscription {
  dispose(): void;
}
interface OrcaPlugin {
  request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  on(name: string, handler: (payload: any) => void): OrcaSubscription | void;
}

function orcaPlugin(): OrcaPlugin | null {
  const o = (globalThis as { orca?: { plugin?: OrcaPlugin } }).orca;
  return o?.plugin ?? null;
}

export function toPanelError(e: unknown): PanelError {
  if (e instanceof PanelError) return e;
  const o = (e ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof o.code === "string" && o.code ? o.code : "action_failed";
  const message = typeof o.message === "string" && o.message ? o.message : "Something went wrong";
  return new PanelError(code, message);
}

type MockClient = { request(name: string, input?: unknown): Promise<unknown>; subscribeEvents?(handler: (event: unknown) => void): () => void };
let mock: Promise<MockClient> | null = null;
function loadMock(): Promise<MockClient> {
  // Statically replaced by Vite, so the demo data never reaches the plugin build.
  if (import.meta.env.VITE_MOCK) return (mock ??= import("./mockClient").then((m) => m.mockClient));
  return Promise.reject(new PanelError("unavailable", "Open this panel inside ORCA"));
}

async function request<T>(name: string, input?: unknown): Promise<T> {
  const plugin = orcaPlugin();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PanelError("timeout", "The ClaudeBridge worker did not answer in time")), REQUEST_TIMEOUT_MS);
  });
  try {
    const call = plugin ? plugin.request(name, input ?? {}, { timeoutMs: REQUEST_TIMEOUT_MS }) : loadMock().then((m) => m.request(name, input));
    call.catch(() => {}); // a late rejection after the timeout is not unhandled
    return (await Promise.race([call, timeout])) as T;
  } catch (e) {
    throw toPanelError(e);
  } finally {
    clearTimeout(timer);
  }
}

function subscribe(name: string, handler: (payload: unknown) => void): () => void {
  const plugin = orcaPlugin();
  if (!plugin) {
    // Demo build only: the mock can emit a few live events so the panel can be reviewed without ORCA.
    if (!import.meta.env.VITE_MOCK || name !== "cb.event") return () => {};
    let off: (() => void) | undefined;
    let cancelled = false;
    void loadMock().then((m) => {
      if (!cancelled) off = m.subscribeEvents?.(handler);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }
  const sub = plugin.on(name, handler);
  return () => sub?.dispose();
}

export const panelClient = {
  request,
  onEvent: (handler: (event: unknown) => void) => subscribe("cb.event", handler),
  onResync: (handler: () => void) => subscribe("cb.resync", () => handler()),
};
