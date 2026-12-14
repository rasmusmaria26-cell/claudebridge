/**
 * Deployment endpoints. Leave both variables unset for the local Vite proxy
 * and the single-origin Docker deployment.
 *
 * Render hosts the dashboard and API on distinct origins, so its static-site
 * build supplies both absolute URLs.
 */
function configured(value: string | undefined): string | null {
  const trimmed = value?.trim().replace(/\/+$/, "");
  return trimmed || null;
}

/** Demo mode (`npm run dev:mock`): the dashboard runs on built-in sample data with no backend. */
export const isMock = import.meta.env.VITE_MOCK === "1";

export const apiBaseUrl = configured(import.meta.env.VITE_API_BASE_URL) ?? "/api/v1";

export function defaultWebSocketUrl(): string {
  const configuredUrl = configured(import.meta.env.VITE_WS_URL);
  if (configuredUrl) return configuredUrl;

  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/api/v1/ws`;
}

/**
 * Origin of the ClaudeBridge server that agents must call (MCP, runner, hook).
 * With separate dashboard/API hosts (Render) this is the API origin, not the dashboard's.
 */
export function serverOrigin(): string {
  if (/^https?:\/\//i.test(apiBaseUrl)) {
    try {
      return new URL(apiBaseUrl).origin;
    } catch {
      /* fall through to the page origin */
    }
  }
  return window.location.origin;
}
