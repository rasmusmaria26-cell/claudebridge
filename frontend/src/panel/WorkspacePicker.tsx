import { useState } from "react";
import { toneFor, Pill } from "../components/ui";
import { toPanelError, type WorkspaceRef } from "./client";
import { Empty, ErrorBox } from "./parts";

export default function WorkspacePicker({ workspaces, onPick }: { workspaces: WorkspaceRef[]; onPick: (id: string) => Promise<void> }) {
  const [error, setError] = useState<Error | null>(null);
  if (workspaces.length === 0) {
    return (
      <div className="panel-card space-y-2 rounded-xl p-3">
        <h2 className="text-[13px] font-semibold text-ink">No workspace</h2>
        <Empty>Your account is not a member of any workspace. Ask an admin to invite you.</Empty>
      </div>
    );
  }
  return (
    <div className="panel-card min-w-0 space-y-2.5 rounded-xl p-3">
      <h2 className="text-[13px] font-semibold text-ink">Choose a workspace</h2>
      <ul className="min-w-0 space-y-1.5">
        {workspaces.map((w) => (
          <li key={w.id} className="min-w-0">
            <button
              type="button"
              onClick={() => onPick(w.id).catch((e) => setError(toPanelError(e)))}
              className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left"
            >
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{w.name}</span>
              <Pill tone={toneFor(w.role)} className="shrink-0 capitalize">
                {w.role}
              </Pill>
            </button>
          </li>
        ))}
      </ul>
      {error && <ErrorBox error={error} />}
    </div>
  );
}
