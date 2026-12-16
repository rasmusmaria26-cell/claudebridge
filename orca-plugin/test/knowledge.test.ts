import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import {
  parseActivityInput,
  parseCreateMemoryInput,
  parseDecideDecisionInput,
  parseMemorySearchInput,
} from "../worker/validate";
import { json, makeFetch, makeOrca, UUID, UUID2 } from "./helpers";

function setup(role = "member") {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/auth/login")) return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (u.pathname.endsWith("/auth/refresh")) return json({ access_token: "acc", refresh_token: "ref2", expires_in: 900 });
    if (u.pathname.endsWith("/auth/me")) {
      return json({ user: { id: UUID, email: "a@b.c", display_name: "A" }, workspaces: [{ id: UUID, name: "Team", role }] });
    }
    if (u.pathname.endsWith("/activity")) return json({ items: [], next_cursor: null });
    return json([]);
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p", signal: new AbortController().signal }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  return { f, call, login };
}

describe("memory & activity validation", () => {
  it("validates memory search, create, decisions, and activity parameters", () => {
    expect(parseMemorySearchInput({ q: "jwt", projectId: UUID2, category: "architecture", limit: 15 })).toEqual({
      q: "jwt",
      projectId: UUID2,
      category: "architecture",
      limit: 15,
    });
    expect(() => parseMemorySearchInput({ category: "bad" })).toThrow();
    expect(() => parseCreateMemoryInput({ projectId: UUID2, category: "discovery", title: "   ", content: "x" })).toThrow();
    expect(parseDecideDecisionInput({ decisionId: UUID2, decision: "approve" })).toEqual({
      decisionId: UUID2,
      decision: "approve",
    });
    expect(() => parseDecideDecisionInput({ decisionId: UUID2, decision: "maybe" })).toThrow();
    expect(parseActivityInput({ resourceType: "task", actionPrefix: "task.failed", limit: 25 })).toEqual({
      resourceType: "task",
      actionPrefix: "task.failed",
      limit: 25,
    });
  });
});

describe("memory, decisions & activity worker handlers", () => {
  it("reads memory/decisions/activity and blocks writes for viewers or manager preview", async () => {
    const viewer = setup("viewer");
    await viewer.login();
    await viewer.call("cb.memorySearch", { q: "auth", projectId: UUID2 });
    await viewer.call("cb.projectDecisions", { projectId: UUID2 });
    await viewer.call("cb.activity", { resourceType: "task" });
    await expect(
      viewer.call("cb.createMemory", { projectId: UUID2, category: "discovery", title: "t", content: "c" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(viewer.call("cb.decideDecision", { decisionId: UUID2, decision: "approve" })).rejects.toMatchObject({
      code: "forbidden",
    });

    const member = setup("member");
    await member.login();
    await member.call("cb.createMemory", { projectId: UUID2, category: "lesson_learned", title: "Tip", content: "Use UTC" });
    await member.call("cb.decideDecision", { decisionId: UUID2, decision: "approve" });
    expect(member.f.calls.some((c) => c.method === "POST" && c.url.endsWith("/memory"))).toBe(true);
    expect(member.f.calls.some((c) => c.method === "POST" && c.url.endsWith(`/decisions/${UUID2}/approve`))).toBe(true);

    await member.call("cb.setPreview", { on: true });
    await expect(member.call("cb.decideDecision", { decisionId: UUID2, decision: "reject" })).rejects.toMatchObject({
      code: "preview_active",
    });
  });
});
