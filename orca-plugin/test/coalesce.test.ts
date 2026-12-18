import { describe, expect, it } from "vitest";
import { Upstream } from "../worker/upstream";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

function setup(taskResponse: () => Response | Promise<Response>) {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/auth/login")) return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (u.pathname.endsWith("/auth/logout")) return new Response(null, { status: 204 });
    return taskResponse();
  });
  const up = new Upstream({ orca, fetchImpl: f.fn });
  up.setServer(new URL("http://127.0.0.1:8010"));
  const gets = () => f.calls.filter((c) => c.method === "GET").length;
  return { up, f, gets };
}

const PATH = `/tasks?workspace_id=${UUID}` as never;

describe("in-flight GET coalescing", () => {
  it("shares one request between identical concurrent GETs", async () => {
    const { up, gets } = setup(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return json({ items: [1] });
    });
    await up.login("a@b.c", "pw", new URL("http://127.0.0.1:8010"));
    const [a, b] = await Promise.all([up.get(PATH), up.get(PATH)]);
    expect(a).toEqual({ items: [1] });
    expect(b).toEqual({ items: [1] });
    expect(gets()).toBe(1);
  });

  it("does not cache after the request settles", async () => {
    const { up, gets } = setup(() => json({ items: [] }));
    await up.login("a@b.c", "pw", new URL("http://127.0.0.1:8010"));
    await up.get(PATH);
    await up.get(PATH);
    expect(gets()).toBe(2);
  });

  it("does not replay a failure to later callers", async () => {
    let n = 0;
    const { up, gets } = setup(() => (n++ === 0 ? json({ error: { code: "server_error", message: "x" } }, 500) : json({ items: [2] })));
    await up.login("a@b.c", "pw", new URL("http://127.0.0.1:8010"));
    await expect(up.get(PATH)).rejects.toBeTruthy();
    await expect(up.get(PATH)).resolves.toEqual({ items: [2] });
    expect(gets()).toBe(2);
  });

  it("keeps different paths (workspaces) separate", async () => {
    const { up, gets } = setup(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return json({ items: [] });
    });
    await up.login("a@b.c", "pw", new URL("http://127.0.0.1:8010"));
    await Promise.all([up.get(PATH), up.get(`/tasks?workspace_id=${UUID.replace("1", "2")}` as never)]);
    expect(gets()).toBe(2);
  });

  it("a sign-out starts a new key so an old session's response is not handed out", async () => {
    const { up, gets } = setup(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return json({ items: [] });
    });
    await up.login("a@b.c", "pw", new URL("http://127.0.0.1:8010"));
    const first = up.get(PATH);
    await up.logout();
    await up.login("b@b.c", "pw", new URL("http://127.0.0.1:8010"));
    const second = up.get(PATH);
    await Promise.allSettled([first, second]);
    expect(gets()).toBe(2);
  });
});
