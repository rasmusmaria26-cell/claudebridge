import type { Host } from "../types/api";

/** pipx install line. The ref moves to `main` once the runner packaging is merged there. */
export const RUNNER_INSTALL_CMD =
  'pipx install "git+https://github.com/rasmusmaria26-cell/claudebridge.git@dev/multi-agent-executors#subdirectory=agent-runner"';

/**
 * The copy-paste commands to onboard a computer. They contain only the server address: the person logs in
 * (and the host token is created and stored in the OS keyring) inside their own terminal, so no secret
 * ever appears in the dashboard, the clipboard or a chat transcript.
 */
export function runnerSetupCommands(server: string) {
  const origin = server.replace(/\/+$/, "");
  const setup = `claude-bridge-runner setup --server ${origin}`;
  return {
    install: RUNNER_INSTALL_CMD,
    setup,
    all: `${RUNNER_INSTALL_CMD}\n${setup}`,
    fallback: `<venv>\\Scripts\\python.exe -m claude_bridge_runner setup --server ${origin}`,
  };
}

function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** One line shown under a host that is not online; undefined when there is nothing to troubleshoot. */
export function hostHint(h: Host, now = Date.now()): string | undefined {
  if (h.status === "online") return undefined;
  if (h.status === "revoked") return "Revoked: set this computer up again to create a new host.";
  return (
    `Offline, last seen ${ago(h.last_seen_at, now)}. On that computer run \`claude-bridge-runner doctor\` ` +
    "(it must be signed in to Windows; a revoked or old token needs `setup --rotate`)."
  );
}
