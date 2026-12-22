import type { Me, WorkerHost } from "./types";

export type AllowedGet =
  | "/auth/me"
  | `/tasks?${string}`
  | `/tasks/${string}`
  | `/projects?${string}`
  | `/projects/${string}/context`
  | `/projects/${string}/decisions`
  | `/agents?${string}`
  | `/hosts?${string}`
  | `/overview?${string}`
  | `/activity?${string}`
  | `/memory/search?${string}`
  | `/messages?${string}`
  | `/approvals?${string}`
  | `/channels?${string}`
  | `/channels/directory?${string}`
  | `/channels/${string}/messages?${string}`
  | `/channels/${string}/scheduled?${string}`
  | `/channels/${string}/pins`
  | `/reminders?${string}`
  | `/workspaces/${string}/invites`;
export type AllowedDelete =
  | `/hosts/${string}`
  | `/scheduled-messages/${string}`
  | `/channels/${string}/messages/${string}`
  | `/workspaces/${string}/invites/${string}`;
export type AllowedPatch = `/channels/${string}/messages/${string}` | "/auth/profile";
export type AllowedPost =
  | "/auth/login"
  | "/auth/signup"
  | "/auth/refresh"
  | "/auth/logout"
  | "/auth/change-password"
  | "/auth/logout-all"
  | "/hosts/register"
  | "/agents/register"
  | `/workspaces/${string}/invites`
  | `/invites/${string}/accept`
  | "/projects"
  | `/projects/${string}/provision-agents`
  | "/memory"
  | `/decisions/${string}/approve`
  | `/decisions/${string}/reject`
  | "/tasks"
  | `/tasks/${string}/review`
  | `/tasks/${string}/retry`
  | `/tasks/${string}/assign`
  | `/approvals/${string}/approve`
  | `/approvals/${string}/reject`
  | "/channels"
  | "/channels/dm"
  | `/channels/${string}/messages`
  | `/channels/${string}/messages/${string}/react`
  | `/channels/${string}/messages/${string}/pin`
  | `/channels/${string}/read`
  | `/channels/${string}/typing`
  | `/channels/${string}/viewing`
  | `/channels/${string}/schedule`
  | "/reminders"
  | `/reminders/${string}/dismiss`;

export class UpstreamError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 0,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

const REFRESH_KEY = "refresh_token";
const SKEW_MS = 30_000;
const TIMEOUT_MS = 15_000;
const SAFE_PATH = /^\/[A-Za-z0-9][A-Za-z0-9_\-/?=&.%:,]*$/;

interface Deps {
  orca: WorkerHost;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * The only network client in the worker. Talks to the configured origin, never follows redirects, keeps the
 * access token in memory and the refresh token in the OS keyring (secrets:own) when one is available.
 */
export class Upstream {
  private server: URL | null = null;
  private refreshToken: string | null = null;
  private access: { token: string; expiresAt: number } | null = null;
  private persist = false;
  private epoch = 0; // bumped whenever the session is cleared or replaced; stale async results are dropped
  private refreshing: Promise<void> | null = null;
  // Identical GETs issued while one is already in flight share its response. Keyed by session
  // epoch + origin + full path (workspace id is in the path), removed as soon as it settles, so a
  // failure is never replayed, nothing is cached for later, and a sign-out or server change starts
  // a new key. Writes are never coalesced.
  private readonly inflightGets = new Map<string, Promise<unknown>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly orca: WorkerHost;

  constructor(deps: Deps) {
    this.orca = deps.orca;
    this.fetchImpl = deps.fetchImpl ?? ((...a) => globalThis.fetch(...a));
    this.now = deps.now ?? Date.now;
  }

  setServer(url: URL): void {
    if (this.server && this.server.origin !== url.origin) this.clearMemory();
    this.server = url;
  }

  serverUrl(): URL | null {
    return this.server;
  }

  keyring(): "os-keyring" | "memory-only" {
    return this.persist ? "os-keyring" : "memory-only";
  }

  hasSession(): boolean {
    return this.refreshToken !== null;
  }

  /** Detect keyring support and restore a stored refresh token. */
  async init(): Promise<void> {
    try {
      const p = await this.orca.host.call("secrets.protection", {});
      this.persist = p?.status === "os-keyring";
    } catch {
      this.persist = false;
    }
    if (!this.persist) return;
    try {
      const r = await this.orca.host.call("secrets.get", { key: REFRESH_KEY });
      if (typeof r?.value !== "string" || !r.value) return;
      if (!this.server) return; // cannot tell which origin it belongs to yet
      let stored: { origin?: unknown; token?: unknown } | null = null;
      try {
        stored = JSON.parse(r.value);
      } catch {
        stored = null;
      }
      if (stored && stored.origin === this.server.origin && typeof stored.token === "string" && stored.token) {
        this.refreshToken = stored.token;
      } else {
        await this.deleteSecret(); // another server's token, or an unknown format
      }
    } catch {
      this.persist = false;
    }
  }

  /**
   * Signs in. With `server`, the login is tried against that server first and the current session and server
   * are replaced only if it succeeds.
   */
  async login(email: string, password: string, server?: URL): Promise<void> {
    const target = server ?? this.server;
    if (!target) throw new UpstreamError("no_server", "No server configured");
    const t = await this.raw<TokenBody>("POST", "/auth/login", { email, password }, undefined, target);
    this.clearMemory(); // new session: invalidates any refresh still in flight for the old one
    this.server = target;
    await this.adopt(t, this.epoch);
  }

  async previewInvite<T>(token: string, server?: URL): Promise<T> {
    const target = server ?? this.server;
    if (!target) throw new UpstreamError("no_server", "No server configured");
    return this.raw<T>("GET", `/invites/${encodeURIComponent(token)}`, undefined, undefined, target);
  }

  async signupWithInvite(
    body: { email: string; password: string; display_name: string; workspace_invite_token: string },
    server?: URL,
  ): Promise<{ workspace_id?: string }> {
    const target = server ?? this.server;
    if (!target) throw new UpstreamError("no_server", "No server configured");
    const res = await this.raw<{ workspace?: { id?: string } }>("POST", "/auth/signup", body, undefined, target);
    await this.login(body.email, body.password, target);
    return { workspace_id: typeof res?.workspace?.id === "string" ? res.workspace.id : undefined };
  }

  /** Public sign-up rules of a server (pre-login, so it takes an explicit target like previewInvite). */
  async authConfig<T>(server?: URL): Promise<T> {
    const target = server ?? this.server;
    if (!target) throw new UpstreamError("no_server", "No server configured");
    return this.raw<T>("GET", "/auth/config", undefined, undefined, target);
  }

  /**
   * Creates an account and signs in with the same credentials. Neither the password nor the invite code is
   * kept: they live only in this call. A failure leaves any existing session and server untouched.
   */
  async signup(
    body: { email: string; password: string; display_name: string; invite_code?: string },
    server?: URL,
  ): Promise<void> {
    const target = server ?? this.server;
    if (!target) throw new UpstreamError("no_server", "No server configured");
    await this.raw("POST", "/auth/signup", body, undefined, target);
    await this.login(body.email, body.password, target);
  }

  async logout(): Promise<void> {
    const rt = this.refreshToken;
    this.clearMemory();
    if (rt && this.server) {
      try {
        await this.raw("POST", "/auth/logout", { refresh_token: rt });
      } catch {
        // Best effort: the local session is cleared either way.
      }
    }
    await this.deleteSecret();
  }

  async accessToken(): Promise<string> {
    if (!this.refreshToken) throw new UpstreamError("signed_out", "Not signed in");
    if (this.access && this.access.expiresAt - SKEW_MS > this.now()) return this.access.token;
    await this.refresh();
    if (!this.access) throw new UpstreamError("signed_out", "Not signed in");
    return this.access.token;
  }

  me(): Promise<Me> {
    return this.get<Me>("/auth/me");
  }

  get<T>(path: AllowedGet): Promise<T> {
    const key = `${this.epoch}|${this.server?.origin ?? ""}|${path}`;
    const existing = this.inflightGets.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = this.authed<T>("GET", path).finally(() => {
      if (this.inflightGets.get(key) === p) this.inflightGets.delete(key);
    });
    this.inflightGets.set(key, p);
    return p;
  }

  post<T>(path: AllowedPost, body: unknown): Promise<T> {
    if (path === "/auth/login" || path === "/auth/signup" || path === "/auth/refresh" || path === "/auth/logout") {
      return this.raw<T>("POST", path, body);
    }
    if (path === "/auth/change-password" || path === "/auth/logout-all") return this.authedOnce<T>(path, body);
    return this.authed<T>("POST", path, body);
  }

  /**
   * Changes the password. The server revokes every session including this one's tokens and returns a fresh
   * pair, which replaces them here (memory and keyring) so this session stays signed in.
   */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    if (this.refreshing) await this.refreshing.catch(() => undefined); // never rotate a refresh token mid-change
    const epoch = this.epoch;
    const t = await this.authedOnce<TokenBody>("/auth/change-password", { current_password: currentPassword, new_password: newPassword });
    await this.adopt(t, epoch);
  }

  /**
   * Signs every device out. The local session and keyring entry are cleared only once the server has done it
   * (or reports the session is already dead), so a network failure leaves the user able to retry.
   */
  async logoutAll(): Promise<void> {
    try {
      await this.authedOnce("/auth/logout-all", {});
    } catch (e) {
      const dead = e instanceof UpstreamError && (e.code === "signed_out" || e.status === 401);
      if (!dead) throw e;
    }
    await this.clearSession();
  }

  patch<T>(path: AllowedPatch, body: unknown): Promise<T> {
    return this.authed<T>("PATCH", path, body);
  }

  delete<T>(path: AllowedDelete): Promise<T> {
    return this.authed<T>("DELETE", path);
  }

  del<T>(path: AllowedDelete): Promise<T> {
    return this.delete<T>(path);
  }

  // ---- internals ----

  private async authed<T>(method: string, path: string, body?: unknown): Promise<T> {
    const first = await this.accessToken();
    try {
      return await this.raw<T>(method, path, body, first);
    } catch (e) {
      if (!(e instanceof UpstreamError) || e.status !== 401) throw e;
      // One retry with a fresh token. If a concurrent call already rotated it, reuse that one.
      if (this.access && this.access.token === first) await this.refresh();
      const second = await this.accessToken();
      return this.raw<T>(method, path, body, second);
    }
  }

  /** Authenticated POST without the refresh-and-retry of authed(): used where a replay would double-count (throttles) or re-run a destructive call. */
  private async authedOnce<T>(path: string, body: unknown): Promise<T> {
    const token = await this.accessToken();
    return this.raw<T>("POST", path, body, token);
  }

  private refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const rt = this.refreshToken;
    if (!rt) throw new UpstreamError("signed_out", "Not signed in");
    const epoch = this.epoch;
    let t: TokenBody;
    try {
      t = await this.raw<TokenBody>("POST", "/auth/refresh", { refresh_token: rt });
    } catch (e) {
      if (e instanceof UpstreamError && (e.status === 401 || e.status === 403)) {
        if (epoch !== this.epoch) return; // the session changed meanwhile; this answer is about an old one
        await this.clearSession();
        throw new UpstreamError("signed_out", "Session expired. Sign in again.", e.status);
      }
      throw e;
    }
    if (epoch !== this.epoch) return;
    await this.adopt(t, epoch);
  }

  private async adopt(t: TokenBody, epoch: number): Promise<void> {
    if (!t || typeof t.access_token !== "string" || typeof t.refresh_token !== "string") {
      throw new UpstreamError("bad_response", "Unexpected response from the server");
    }
    if (epoch !== this.epoch || !this.server) return;
    const origin = this.server.origin;
    this.access = { token: t.access_token, expiresAt: this.now() + Math.max(0, Number(t.expires_in) || 0) * 1000 };
    this.refreshToken = t.refresh_token;
    if (this.persist) {
      try {
        await this.orca.host.call("secrets.set", { key: REFRESH_KEY, value: JSON.stringify({ origin, token: t.refresh_token }) });
        if (epoch !== this.epoch && !this.refreshToken) await this.deleteSecret(); // cleared while writing
      } catch {
        this.persist = false; // keyring failed: keep the session in memory only
        this.orca.log("keyring unavailable; session kept in memory only");
      }
    }
  }

  private clearMemory(): void {
    this.epoch++;
    this.refreshToken = null;
    this.access = null;
  }

  private async clearSession(): Promise<void> {
    this.clearMemory();
    await this.deleteSecret();
  }

  private async deleteSecret(): Promise<void> {
    try {
      await this.orca.host.call("secrets.delete", { key: REFRESH_KEY });
    } catch {
      // Nothing stored, or no keyring.
    }
  }

  private async raw<T>(method: string, path: string, body?: unknown, token?: string, target?: URL): Promise<T> {
    const server = target ?? this.server;
    if (!server) throw new UpstreamError("no_server", "No server configured");
    if (typeof path !== "string" || !SAFE_PATH.test(path)) throw new UpstreamError("invalid_path", "Refused an unexpected request path");
    const url = new URL(`/api/v1${path}`, server);
    if (url.origin !== server.origin) throw new UpstreamError("invalid_path", "Refused a request outside the configured server");
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new UpstreamError("upstream_unreachable", "Cannot reach the ClaudeBridge server");
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      throw new UpstreamError("redirect_refused", "The server tried to redirect; redirects are not followed", res.status);
    }
    if (res.status === 204) return undefined as T;
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = data?.error;
      if (res.status === 429) {
        const wait = Number(res.headers?.get?.("retry-after"));
        if (Number.isFinite(wait) && wait > 0) {
          const text = wait < 90 ? `${Math.ceil(wait)} seconds` : `${Math.ceil(wait / 60)} minutes`;
          throw new UpstreamError(typeof err?.code === "string" ? err.code : "rate_limited", `Too many attempts. Try again in ${text}.`, 429);
        }
      }
      throw new UpstreamError(typeof err?.code === "string" ? err.code : `http_${res.status}`, typeof err?.message === "string" ? err.message : `Request failed (${res.status})`, res.status);
    }
    return data as T;
  }
}

interface TokenBody {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}
