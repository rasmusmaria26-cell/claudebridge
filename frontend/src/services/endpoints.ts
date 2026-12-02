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

export const apiBaseUrl = configured(import.meta.env.VITE_API_BASE_URL) ?? "/api/v1";

export function defaultWebSocketUrl(): string {
  const configuredUrl = configured(import.meta.env.VITE_WS_URL);
  if (configuredUrl) return configuredUrl;

  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/api/v1/ws`;
}
