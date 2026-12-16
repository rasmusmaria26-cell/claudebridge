import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { StatusPill } from "../components/ui";
import { MEMORY_CATEGORIES, type Agent, type Decision, type MemoryCategory, type MemoryEntry, type Project } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { canReview } from "./NeedsReview";
import { Empty, ErrorBox, Loading, SmallButton, SubHeader } from "./parts";

const fieldCls =
  "w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2 py-1 text-[11.5px] text-ink placeholder:text-faint focus:border-accent/60";

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  project_context: "Context",
  architecture: "Architecture",
  discovery: "Discovery",
  task_finding: "Finding",
  lesson_learned: "Lesson",
};

/** Compact ORCA view for shared project memory (full-text search + add note) and technical decisions. */
export default function MemoryView({
  projects,
  agents,
  role,
  previewManager,
  initialProjectId,
  refreshKey,
  onBack,
  onChanged,
}: {
  projects: Project[];
  agents: Agent[];
  role?: "owner" | "admin" | "member" | "viewer" | null;
  previewManager?: boolean;
  initialProjectId?: string;
  refreshKey: number;
  onBack: () => void;
  onChanged: () => void;
}) {
  const writable = canReview(role, previewManager);
  const [projectId, setProjectId] = useState(() => initialProjectId || projects[0]?.id || "");
  const activeProjectId = projectId && projects.some((p) => p.id === projectId) ? projectId : (projects[0]?.id ?? "");

  const [subTab, setSubTab] = useState<"memory" | "decisions">("memory");
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("");
  const [memories, setMemories] = useState<MemoryEntry[] | null>(null);
  const [decisions, setDecisions] = useState<Decision[] | null>(null);
  const [memErr, setMemErr] = useState<Error | null>(null);
  const [decErr, setDecErr] = useState<Error | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [newCat, setNewCat] = useState<MemoryCategory>("project_context");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<Error | null>(null);
  const [confirmDec, setConfirmDec] = useState<{ id: string; decision: "approve" | "reject" } | null>(null);

  const reqSeq = useRef(0);
  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);

  const loadMemories = useCallback(async (q: string, cat: string, pid: string) => {
    const mine = ++reqSeq.current;
    try {
      const rows = await panelClient.request<MemoryEntry[]>("cb.memorySearch", {
        ...(q.trim() ? { q: q.trim() } : {}),
        ...(cat ? { category: cat } : {}),
        ...(pid ? { projectId: pid } : {}),
        limit: 30,
      });
      if (mine !== reqSeq.current) return;
      setMemories(Array.isArray(rows) ? rows : []);
      setMemErr(null);
    } catch (e) {
      if (mine !== reqSeq.current) return;
      setMemErr(toPanelError(e));
    }
  }, []);

  const loadDecisions = useCallback(async (pid: string) => {
    if (!pid) {
      setDecisions([]);
      return;
    }
    try {
      const rows = await panelClient.request<Decision[]>("cb.projectDecisions", { projectId: pid });
      setDecisions(Array.isArray(rows) ? rows : []);
      setDecErr(null);
    } catch (e) {
      setDecErr(toPanelError(e));
    }
  }, []);

  useEffect(() => {
    void loadMemories(query, categoryFilter, activeProjectId);
  }, [loadMemories, query, categoryFilter, activeProjectId, refreshKey]);

  useEffect(() => {
    void loadDecisions(activeProjectId);
  }, [loadDecisions, activeProjectId, refreshKey]);

  async function saveNote(e: FormEvent) {
    e.preventDefault();
    if (!activeProjectId || busy || !newTitle.trim() || !newContent.trim()) return;
    setBusy(true);
    setActErr(null);
    try {
      await panelClient.request("cb.createMemory", {
        projectId: activeProjectId,
        category: newCat,
        title: newTitle.trim(),
        content: newContent.trim(),
      });
      setNewTitle("");
      setNewContent("");
      setAdding(false);
      onChanged();
      await loadMemories(query, categoryFilter, activeProjectId);
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  async function decide(decisionId: string, decision: "approve" | "reject") {
    if (busy) return;
    setConfirmDec(null);
    setBusy(true);
    setActErr(null);
    try {
      await panelClient.request("cb.decideDecision", { decisionId, decision });
      onChanged();
      await loadDecisions(activeProjectId);
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  const pendingDecisions = (decisions ?? []).filter((d) => d.status === "proposed").length;

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Memory & decisions" onBack={onBack} />

      {projects.length > 0 && (
        <select
          aria-label="Project"
          value={activeProjectId}
          onChange={(e) => setProjectId(e.target.value)}
          className={`h-7 ${fieldCls}`}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      )}

      <div role="tablist" aria-label="Knowledge views" className="panel-card grid grid-cols-2 gap-1 rounded-xl p-1">
        {(
          [
            ["memory", "Context", undefined],
            ["decisions", "Decisions", pendingDecisions > 0 ? pendingDecisions : undefined],
          ] as const
        ).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={subTab === id}
            onClick={() => setSubTab(id)}
            className={`flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
              subTab === id ? "border border-accent/35 bg-accent/18 text-ink" : "border border-transparent text-muted hover:bg-surface2 hover:text-ink"
            }`}
          >
            <span className="truncate">{label}</span>
            {count !== undefined && (
              <span className="shrink-0 rounded-full border border-warn/40 bg-warn/15 px-1.5 text-[9.5px] font-semibold tabular-nums text-warn">
                {count}
              </span>
            )}
          </button>
        ))}
      </div>

      {actErr && <ErrorBox error={actErr} />}

      {subTab === "memory" ? (
        <div className="min-w-0 space-y-2">
          <div className="panel-card min-w-0 space-y-1.5 rounded-xl p-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <input
                type="search"
                aria-label="Search memory"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search project memory…"
                className={`h-7 flex-1 ${fieldCls}`}
              />
              {writable && activeProjectId && (
                <SmallButton
                  variant={adding ? "default" : "primary"}
                  className="shrink-0 whitespace-nowrap"
                  onClick={() => setAdding((v) => !v)}
                >
                  {adding ? "Close" : "+ Note"}
                </SmallButton>
              )}
            </div>
            <select
              aria-label="Memory category filter"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className={`h-7 ${fieldCls}`}
            >
              <option value="">All categories</option>
              {MEMORY_CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
              ))}
            </select>
          </div>

          {adding && writable && (
            <form onSubmit={saveNote} aria-label="Add project memory" className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
              <select
                aria-label="Note category"
                value={newCat}
                onChange={(e) => setNewCat(e.target.value as MemoryCategory)}
                className={`h-7 ${fieldCls}`}
              >
                {MEMORY_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
                ))}
              </select>
              <input
                aria-label="Note title"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Short title"
                maxLength={300}
                required
                className={`h-7 ${fieldCls}`}
              />
              <textarea
                aria-label="Note content"
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder="Context, discovery, or lesson learned…"
                rows={3}
                required
                className={fieldCls}
              />
              <SmallButton type="submit" variant="primary" disabled={busy || !newTitle.trim() || !newContent.trim()} className="w-full">
                {busy ? "Saving…" : "Save to memory"}
              </SmallButton>
            </form>
          )}

          {memErr ? (
            <ErrorBox error={memErr} onRetry={() => void loadMemories(query, categoryFilter, activeProjectId)} />
          ) : memories === null ? (
            <Loading label="Loading memory" />
          ) : memories.length === 0 ? (
            <div className="panel-card rounded-xl p-3">
              <Empty>{query.trim() ? "No matching memory entries." : "No shared memory notes for this project yet."}</Empty>
            </div>
          ) : (
            <ul className="min-w-0 space-y-1.5" aria-label="Project memory list">
              {memories.map((m) => {
                const open = expandedId === m.id;
                return (
                  <li key={m.id} className="panel-row min-w-0 space-y-1 rounded-xl p-2.5">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setExpandedId((cur) => (cur === m.id ? null : m.id))}
                      className="flex w-full min-w-0 cursor-pointer items-start justify-between gap-2 text-left"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="break-words text-[11.5px] font-semibold text-ink">{m.title}</p>
                        <p className="text-[10px] text-faint">
                          {CATEGORY_LABEL[m.category] ?? m.category} · v{m.version}
                        </p>
                      </div>
                      <span aria-hidden="true" className="shrink-0 text-[10px] text-faint">{open ? "▾" : "▸"}</span>
                    </button>
                    <p className={`break-words whitespace-pre-wrap text-[11px] leading-snug text-muted ${open ? "" : "line-clamp-2"}`}>
                      {m.content}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : decErr ? (
        <ErrorBox error={decErr} onRetry={() => void loadDecisions(activeProjectId)} />
      ) : decisions === null ? (
        <Loading label="Loading decisions" />
      ) : decisions.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No technical decisions recorded for this project yet.</Empty>
        </div>
      ) : (
        <ul className="min-w-0 space-y-2" aria-label="Project decisions list">
          {decisions.map((d) => {
            const proposer = d.proposed_by_agent_id ? (agentNames.get(d.proposed_by_agent_id) ?? "agent") : "teammate";
            return (
              <li key={d.id} className="panel-card min-w-0 space-y-1.5 rounded-xl p-2.5">
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 break-words text-[11.5px] font-semibold text-ink">{d.title}</p>
                  <StatusPill status={d.status} />
                </div>
                <p className="text-[10px] text-faint">Proposed by {proposer}</p>
                <p className="break-words whitespace-pre-wrap text-[11px] text-muted">{d.description}</p>
                {d.rationale && <p className="break-words text-[10.5px] italic text-faint">Why: {d.rationale}</p>}
                {writable && d.status === "proposed" && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {confirmDec?.id === d.id ? (
                      <>
                        <SmallButton
                          variant={confirmDec.decision === "reject" ? "danger" : "primary"}
                          disabled={busy}
                          onClick={() => void decide(d.id, confirmDec.decision)}
                        >
                          Confirm {confirmDec.decision}
                        </SmallButton>
                        <SmallButton disabled={busy} onClick={() => setConfirmDec(null)}>
                          Cancel
                        </SmallButton>
                      </>
                    ) : (
                      <>
                        <SmallButton variant="primary" disabled={busy} aria-label={`Approve decision: ${d.title}`} onClick={() => setConfirmDec({ id: d.id, decision: "approve" })}>
                          Approve
                        </SmallButton>
                        <SmallButton variant="danger" disabled={busy} aria-label={`Reject decision: ${d.title}`} onClick={() => setConfirmDec({ id: d.id, decision: "reject" })}>
                          Reject
                        </SmallButton>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
