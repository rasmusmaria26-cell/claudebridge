import { createHandlers } from "./handlers";
import { createApprovalNotifier, createMessageNotifier, createReminderNotifier, createReviewNotifier } from "./notify";
import { Realtime } from "./realtime";
import type { WorkerHost } from "./types";
import { Upstream } from "./upstream";

export default async function activate(orca: WorkerHost): Promise<void> {
  const upstream = new Upstream({ orca });
  let notifier: ReturnType<typeof createReviewNotifier> | null = null;
  let messageNotifier: ReturnType<typeof createMessageNotifier> | null = null;
  let approvalNotifier: ReturnType<typeof createApprovalNotifier> | null = null;
  let reminderNotifier: ReturnType<typeof createReminderNotifier> | null = null;
  const realtime = new Realtime({
    orca,
    upstream,
    onEvent: (e) => {
      void notifier?.handle(e);
      void messageNotifier?.handle(e);
      void approvalNotifier?.handle(e);
      void reminderNotifier?.handle(e);
    },
  });
  const { handlers, init, notifyState } = createHandlers({
    orca,
    upstream,
    realtime,
    messages: {
      reset: (ws) => messageNotifier?.reset(ws),
      markViewing: (id) => messageNotifier?.markViewing(id),
    },
  });
  notifier = createReviewNotifier({ orca, upstream, state: notifyState });
  messageNotifier = createMessageNotifier({ orca, upstream, state: notifyState });
  approvalNotifier = createApprovalNotifier({ orca, upstream, state: notifyState });
  reminderNotifier = createReminderNotifier({ orca, upstream, state: notifyState });
  for (const [name, fn] of Object.entries(handlers)) orca.panels.handle(name, fn);
  void init().catch(() => orca.log("startup failed; will retry on the first request"));
  orca.log("claudebridge worker started");
}

export async function deactivate(): Promise<void> {}
