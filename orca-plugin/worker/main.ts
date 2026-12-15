import { createHandlers } from "./handlers";
import { createReviewNotifier } from "./notify";
import { Realtime } from "./realtime";
import type { WorkerHost } from "./types";
import { Upstream } from "./upstream";

export default async function activate(orca: WorkerHost): Promise<void> {
  const upstream = new Upstream({ orca });
  let notifier: ReturnType<typeof createReviewNotifier> | null = null;
  const realtime = new Realtime({ orca, upstream, onEvent: (e) => notifier?.handle(e) });
  const { handlers, init, notifyState } = createHandlers({ orca, upstream, realtime });
  notifier = createReviewNotifier({ orca, upstream, state: notifyState });
  for (const [name, fn] of Object.entries(handlers)) orca.panels.handle(name, fn);
  void init().catch(() => orca.log("startup failed; will retry on the first request"));
  orca.log("claudebridge worker started");
}

export async function deactivate(): Promise<void> {}
