import type { MouseEvent } from "react";

interface OrcaFrameShell {
  shell?: { openExternal?: (url: string) => Promise<unknown> };
  host?: { call?: (name: string, params?: unknown) => Promise<unknown> };
}

/**
 * Opens an external URL through ORCA when running inside an isolated ORCA panel frame
 * (`<a target="_blank">` and `window.open` are ignored by the sandbox). Returns true when ORCA handled it.
 */
export function openExternalWithOrca(url: string): boolean {
  const orca = (globalThis as { orca?: OrcaFrameShell }).orca;
  if (typeof orca?.shell?.openExternal === "function") {
    void orca.shell.openExternal(url).catch(() => {});
    return true;
  }
  if (typeof orca?.host?.call === "function") {
    void orca.host.call("shell.openExternal", { url }).catch(() => {});
    return true;
  }
  return false;
}

/** Click handler for `<a target="_blank">` links that run in both ORCA panels and web browsers. */
export function handleExternalLinkClick(url: string, event: Pick<MouseEvent, "preventDefault">): void {
  if (openExternalWithOrca(url)) {
    event.preventDefault();
  }
}
