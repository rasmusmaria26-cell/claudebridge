import { useId, useMemo, useState } from "react";
import type { Project } from "../types/api";
import type { Channel, Directory } from "./chatTypes";
import { Avatar, BotBadge } from "./chatParts";
import { panelClient, toPanelError } from "./client";
import { Empty, ErrorBox, Loading, SmallButton, SubHeader } from "./parts";
import type { PanelError } from "./client";

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const DESC_MAX = 300;

const fieldCls = "h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2 text-[11.5px] text-ink placeholder:text-faint";

export default function NewChannelView({
  directory,
  directoryError,
  projects,
  meId,
  onBack,
  onCreated,
}: {
  directory: Directory | null;
  directoryError: PanelError | null;
  projects: Project[];
  meId: string | null;
  onBack: () => void;
  onCreated: (channel: Channel) => void;
}) {
  const uid = useId();
  const [kind, setKind] = useState<"channel" | "group">("channel");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState("");
  const [users, setUsers] = useState<Set<string>>(new Set());
  const [bots, setBots] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cleaned = name.trim().toLowerCase().replace(/^#/, "");
  const nameOk = NAME_RE.test(cleaned);
  const teammates = useMemo(() => (directory?.users ?? []).filter((u) => u.id !== meId), [directory, meId]);

  const toggle = (set: Set<string>, id: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    apply(next);
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !nameOk) return;
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { name: cleaned, kind };
    if (description.trim()) body.description = description.trim();
    if (projectId) body.projectId = projectId;
    if (users.size > 0) body.memberUserIds = [...users];
    if (bots.size > 0) body.memberAgentIds = [...bots];
    try {
      const channel = await panelClient.request<Channel>("cb.createChannel", body);
      onCreated(channel);
    } catch (err) {
      setError(toPanelError(err).message);
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="New channel or group" onBack={onBack} />
      <form onSubmit={submit} className="panel-card min-w-0 space-y-2.5 rounded-xl p-2.5" aria-label="New channel or group">
        <div role="group" aria-label="Type" className="grid min-w-0 grid-cols-2 gap-1">
          <SmallButton variant={kind === "channel" ? "primary" : "default"} aria-pressed={kind === "channel"} onClick={() => setKind("channel")}>
            Public channel
          </SmallButton>
          <SmallButton variant={kind === "group" ? "primary" : "default"} aria-pressed={kind === "group"} onClick={() => setKind("group")}>
            Private group
          </SmallButton>
        </div>
        <p className="text-[10.5px] text-muted">
          {kind === "channel" ? "Everyone in the workspace can read and join." : "Only the people you add can see it."}
        </p>

        <div className="min-w-0 space-y-1">
          <label htmlFor={`${uid}-name`} className="text-[10.5px] text-muted">
            Name
          </label>
          <input
            id={`${uid}-name`}
            value={name}
            maxLength={41}
            autoComplete="off"
            placeholder={kind === "channel" ? "backend-team" : "release-crew"}
            onChange={(e) => setName(e.target.value)}
            className={fieldCls}
          />
          {name.trim() !== "" && !nameOk && (
            <p className="text-[10.5px] text-warn">Use lowercase letters, numbers, - or _ (up to 40).</p>
          )}
        </div>

        <div className="min-w-0 space-y-1">
          <label htmlFor={`${uid}-desc`} className="text-[10.5px] text-muted">
            Description (optional)
          </label>
          <textarea
            id={`${uid}-desc`}
            value={description}
            maxLength={DESC_MAX}
            rows={2}
            onChange={(e) => setDescription(e.target.value)}
            className="min-h-[40px] w-full min-w-0 resize-none rounded-lg border border-line2 bg-canvas/70 px-2 py-1.5 text-[11.5px] text-ink placeholder:text-faint"
          />
        </div>

        {projects.length > 0 && (
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${uid}-project`} className="text-[10.5px] text-muted">
              Link to a project (optional)
            </label>
            <select id={`${uid}-project`} value={projectId} onChange={(e) => setProjectId(e.target.value)} className={fieldCls}>
              <option value="">No project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <fieldset className="min-w-0 space-y-1">
          <legend className="text-[10.5px] text-muted">{kind === "group" ? "Add members" : "Invite (optional)"}</legend>
          {directoryError ? (
            <ErrorBox error={directoryError} />
          ) : !directory ? (
            <Loading label="Loading people" />
          ) : teammates.length === 0 && directory.agents.length === 0 ? (
            <Empty>No one else in this workspace yet.</Empty>
          ) : (
            <ul className="max-h-40 min-w-0 space-y-0.5 overflow-y-auto">
              {teammates.map((u) => (
                <li key={u.id} className="min-w-0">
                  <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface2">
                    <input type="checkbox" checked={users.has(u.id)} onChange={() => toggle(users, u.id, setUsers)} className="shrink-0" />
                    <Avatar kind="user" name={u.display_name} avatar={u.avatar} size={18} />
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink">{u.display_name}</span>
                  </label>
                </li>
              ))}
              {directory.agents.map((a) => (
                <li key={a.id} className="min-w-0">
                  <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface2">
                    <input type="checkbox" checked={bots.has(a.id)} onChange={() => toggle(bots, a.id, setBots)} className="shrink-0" />
                    <Avatar kind="agent" name={a.name} tool={a.tool} size={18} />
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink">{a.name}</span>
                    <BotBadge />
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        {error && (
          <p role="alert" className="break-words rounded-lg border border-bad/35 bg-bad/10 p-2 text-[11px] text-bad">
            {error}
          </p>
        )}
        <SmallButton type="submit" variant="primary" disabled={busy || !nameOk} className="w-full">
          {busy ? "Creating…" : kind === "channel" ? "Create channel" : "Create group"}
        </SmallButton>
      </form>
    </div>
  );
}
