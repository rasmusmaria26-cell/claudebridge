import { describe, expect, it } from "vitest";
import type { Host } from "../types/api";
import { RUNNER_INSTALL_CMD, hostHint, runnerSetupCommands } from "./runnerSetup";

const host = (over: Partial<Host> = {}): Host => ({
  id: "h1",
  workspace_id: "w",
  owner_id: "u",
  name: "lap",
  status: "offline",
  installed_executors: [],
  configured_project_ids: [],
  runner_version: null,
  last_seen_at: "2026-12-16T09:16:00Z",
  created_at: "2026-12-01T00:00:00Z",
  ...over,
});

describe("runner setup commands", () => {
  it("puts only the server address in the command, never a secret", () => {
    const c = runnerSetupCommands("https://claudebridge-backend-sg.onrender.com/");
    expect(c.setup).toBe("claude-bridge-runner setup --server https://claudebridge-backend-sg.onrender.com");
    expect(c.all).toBe(`${RUNNER_INSTALL_CMD}\n${c.setup}`);
    expect(c.all).not.toMatch(/cbht_|password|token/i);
    expect(RUNNER_INSTALL_CMD).toContain("subdirectory=agent-runner");
  });
});

describe("host troubleshooting hint", () => {
  const now = Date.parse("2026-12-21T09:16:00Z");
  it("explains offline hosts and points at doctor", () => {
    expect(hostHint(host(), now)).toMatch(/Offline, last seen 5 d ago.*claude-bridge-runner doctor.*setup --rotate/);
  });
  it("handles never-seen, revoked and online", () => {
    expect(hostHint(host({ last_seen_at: null }), now)).toMatch(/last seen never/);
    expect(hostHint(host({ status: "revoked" }), now)).toMatch(/set this computer up again/);
    expect(hostHint(host({ status: "online" }), now)).toBeUndefined();
  });
});
