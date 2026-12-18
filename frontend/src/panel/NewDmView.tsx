import { useMemo, useState } from "react";
import type { Channel, Directory } from "./chatTypes";
import { Avatar, BotBadge, StatusDot } from "./chatParts";
import { panelClient, toPanelError, type PanelError } from "./client";
import { Empty, ErrorBox, Loading, SubHeader } from "./parts";

export default function NewDmView({
  directory,
  directoryError,
  meId,
  onBack,
  onOpened,
}: {
  directory: Directory | null;
  directoryError: PanelError | null;
  meId: string | null;
  onBack: () => void;
  onOpened: (channel: Channel) => void;
}) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const users = useMemo(
    () => (directory?.users ?? []).filter((u) => u.id !== meId && (!q || `${u.display_name} ${u.handle}`.toLowerCase().includes(q))),
    [directory, meId, q],
  );
  const agents = useMemo(() => (directory?.agents ?? []).filter((a) => !q || `${a.name} ${a.handle}`.toLowerCase().includes(q)), [directory, q]);

  async function open(kind: "user" | "agent", id: string) {
    if (busy) return;
    setBusy(id);
    setError(null);
    try {
      const channel = await panelClient.request<Channel>("cb.openDm", kind === "user" ? { userId: id } : { agentId: id });
      onOpened(channel);
    } catch (e) {
      setError(toPanelError(e).message);
      setBusy(null);
    }
  }

  const rowCls = "panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-left disabled:cursor-wait disabled:opacity-60";

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="New direct message" onBack={onBack} />
      <input
        type="search"
        aria-label="Find a person or bot"
        placeholder="Find a person or bot"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="h-7 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2 text-[11px] text-ink placeholder:text-faint"
      />
      {error && (
        <p role="alert" className="break-words rounded-lg border border-bad/35 bg-bad/10 p-2 text-[11px] text-bad">
          {error}
        </p>
      )}
      {directoryError ? (
        <ErrorBox error={directoryError} />
      ) : !directory ? (
        <div className="panel-card rounded-xl p-3">
          <Loading label="Loading people" />
        </div>
      ) : users.length === 0 && agents.length === 0 ? (
        <Empty>{q ? "No one matches that." : "No one else in this workspace yet."}</Empty>
      ) : (
        <div className="panel-card min-w-0 space-y-2 rounded-xl p-2">
          {users.length > 0 && (
            <ul aria-label="Teammates" className="min-w-0 space-y-1">
              {users.map((u) => (
                <li key={u.id} className="min-w-0">
                  <button type="button" disabled={busy !== null} onClick={() => void open("user", u.id)} className={rowCls}>
                    <Avatar kind="user" name={u.display_name} avatar={u.avatar} />
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{u.display_name}</span>
                    <span className="shrink-0 text-[10px] capitalize text-faint">{u.role}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {agents.length > 0 && (
            <ul aria-label="Bots" className="min-w-0 space-y-1">
              {agents.map((a) => (
                <li key={a.id} className="min-w-0">
                  <button type="button" disabled={busy !== null} onClick={() => void open("agent", a.id)} className={rowCls}>
                    <Avatar kind="agent" name={a.name} tool={a.tool} />
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{a.name}</span>
                    <BotBadge />
                    <StatusDot status={a.status} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
