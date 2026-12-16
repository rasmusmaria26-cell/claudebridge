import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { extractInviteToken, parseCreateInviteInput, parseJoinInviteInput } from "../worker/validate";
import { json, makeFetch, makeOrca, UUID, UUID2 } from "./helpers";

function setup(role = "owner") {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/auth/signup")) {
      return json(
        {
          user: { id: UUID2, email: c.body.email, display_name: c.body.display_name },
          workspace: { id: UUID2, name: "Acme", role: "member" },
        },
        201,
      );
    }
    if (u.pathname.endsWith("/auth/login")) return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (u.pathname.endsWith("/auth/refresh")) return json({ access_token: "acc", refresh_token: "ref2", expires_in: 900 });
    if (u.pathname.endsWith("/auth/me")) {
      return json({ user: { id: UUID, email: "a@b.c", display_name: "A" }, workspaces: [{ id: UUID, name: "Team", role }] });
    }
    if (u.pathname.endsWith("/invites") && c.method === "POST") {
      return json({ invite: { id: UUID2, role: c.body.role }, token: "cbwi_secret_12345" }, 201);
    }
    if (u.pathname.endsWith("/invites") && c.method === "GET") return json([]);
    if (u.pathname.includes("/invites/") && u.pathname.endsWith("/accept")) {
      return json({ id: UUID2, name: "Acme", role: "member" });
    }
    if (u.pathname.startsWith("/api/v1/invites/")) {
      return json({ workspace_name: "Acme", role: "member", inviter_name: "Owner", allowed_domain: null, expires_at: "2027-01-01T00:00:00Z" });
    }
    if (c.method === "DELETE") return new Response(null, { status: 204 });
    return json({ items: [] });
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p", signal: new AbortController().signal }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  return { f, call, login };
}

describe("invite validation", () => {
  it("extracts tokens from raw cbwi_ strings or full /invite/ URLs", () => {
    expect(extractInviteToken("cbwi_abcDEF_123")).toBe("cbwi_abcDEF_123");
    expect(extractInviteToken("https://app.example.com/invite/cbwi_abcDEF_123?utm=1")).toBe("cbwi_abcDEF_123");
    expect(() => extractInviteToken("short")).toThrow();
  });

  it("validates invite creation and join payloads", () => {
    expect(parseCreateInviteInput({ role: "viewer", expiresInHours: 24, maxUses: 1, label: " QA ", allowedDomain: "acme.com" })).toEqual({
      role: "viewer",
      expires_in_hours: 24,
      max_uses: 1,
      label: "QA",
      allowed_domain: "acme.com",
    });
    expect(() => parseCreateInviteInput({ role: "owner" })).toThrow();
    expect(() => parseJoinInviteInput({ token: "cbwi_12345678", mode: "signup", email: "a@b.c", password: "pw" })).toThrow();
  });
});

describe("invite worker handlers", () => {
  it("gates create/list/revoke behind owner/admin and previewManager", async () => {
    const member = setup("member");
    await member.login();
    await expect(member.call("cb.invites")).rejects.toMatchObject({ code: "forbidden" });
    await expect(member.call("cb.createInvite", { role: "member" })).rejects.toMatchObject({ code: "forbidden" });

    const owner = setup("owner");
    await owner.login();
    const res = await owner.call("cb.createInvite", { role: "member", expiresInHours: 168, maxUses: 5 });
    expect(res.token).toBe("cbwi_secret_12345");
    await owner.call("cb.revokeInvite", { id: UUID2 });

    await owner.call("cb.setPreview", { on: true });
    await expect(owner.call("cb.createInvite", { role: "member" })).rejects.toMatchObject({ code: "preview_active" });
  });

  it("previews unauthenticated invites and signs up + joins cleanly", async () => {
    const { call, f } = setup("member");
    const preview = await call("cb.previewInvite", {
      token: "https://app.example.com/invite/cbwi_token_1234",
      serverUrl: "http://127.0.0.1:8010",
    });
    expect(preview.workspace_name).toBe("Acme");

    const sess = await call("cb.joinInvite", {
      token: "cbwi_token_1234",
      mode: "signup",
      serverUrl: "http://127.0.0.1:8010",
      displayName: "Priya",
      email: "priya@acme.com",
      password: "correct-horse-battery",
    });
    expect(sess.signedIn).toBe(true);
    expect(f.calls.some((c) => c.url.endsWith("/auth/signup") && c.body.workspace_invite_token === "cbwi_token_1234")).toBe(true);
  });
});
