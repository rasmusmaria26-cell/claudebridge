import { afterEach, describe, expect, it, vi } from "vitest";
import { createMessageNotifier } from "../worker/notify";
import { Upstream } from "../worker/upstream";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const GEN = uid(1);
const DM = uid(2);
const DM2 = uid(3);

const ev = (extra: object = {}) => ({ kind: "channel.message_posted", resource_type: "channel", resource_id: GEN, data: {}, ...extra });

interface Ch {
  id: string;
  kind?: string;
  name?: string | null;
  unread?: number;
  mentions?: number;
  last?: string;
  preview?: string;
  peer?: string;
}
const chan = (c: Ch) => ({
  id: c.id,
  kind: c.kind ?? "channel",
  name: c.name === undefined ? "general" : c.name,
  unread_count: c.unread ?? 0,
  unread_mentions: c.mentions ?? 0,
  last_message: c.last ? { id: c.last, created_at: "2026-12-15T10:00:00Z", sender: { kind: "user", id: uid(9), name: "x" }, preview: c.preview ?? "hello there" } : null,
  dm_peer: c.peer ? { kind: "user", id: uid(8), name: c.peer } : null,
});

function mk(opts: { settings?: Record<string, unknown>; role?: string; preview?: boolean } = {}) {
  const orca = makeOrca({ settings: opts.settings });
  const f = makeFetch(() => json({}));
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  let list: unknown[] = [];
  const get = vi.spyOn(upstream, "get").mockImplementation((async () => list) as never);
  const st = { role: (opts.role ?? "member") as string | null, previewManager: opts.preview ?? false, workspaceId: UUID as string | null };
  let now = 1_000_000;
  const n = createMessageNotifier({ orca, upstream, state: () => st, now: () => now });
  const set = (c: Ch[]) => (list = c.map(chan));
  const tick = (ms: number) => (now += ms);
  /** Seeds the snapshot the way a workspace start does, then returns. */
  const seed = async (c: Ch[]) => {
    set(c);
    n.reset(UUID);
    await n.handle(ev({ resource_type: "task" })); // ignored, but awaits the priming
    await vi.waitFor(() => expect(n.sizes().channels).toBe(c.length));
    tick(3000);
  };
  return { orca, n, get, st, set, tick, seed };
}

describe("message notifier", () => {
  afterEach(() => vi.useRealTimers());

  it("seeding is silent, then a DM that raises the unread count notifies with the sender and a short preview", async () => {
    const m = mk();
    await m.seed([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 0 }]);
    expect(m.orca.notifications).toHaveLength(0);
    m.set([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, mentions: 1, last: "m1", preview: "ship it \n now " + "x".repeat(200) }]);
    await m.n.handle(ev({ resource_id: DM }));
    expect(m.orca.notifications).toHaveLength(1);
    const { title, body } = m.orca.notifications[0];
    expect(title).toBe("Bob");
    expect(body!.startsWith("ship it now xxx")).toBe(true);
    expect(body!.length).toBeLessThanOrEqual(80);
    expect(JSON.stringify(m.orca.notifications)).not.toContain(DM);
  });

  it("a channel.viewing event never notifies", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", name: null, peer: "Bob", unread: 0 }]);
    m.set([{ id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, mentions: 1, last: "m1", preview: "hi" }]);
    await m.n.handle(ev({ kind: "channel.viewing", resource_id: DM, data: { actor: { kind: "user", id: "x", name: "Bob" }, state: "viewing" } }));
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("the first snapshot without a prior seed only seeds and never notifies", async () => {
    const m = mk();
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 3, mentions: 3, last: "m1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
    expect(m.get).toHaveBeenCalledTimes(1);
    m.tick(3000);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 4, mentions: 4, last: "m2" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("a public channel title is `<sender> in #channel`, and a mention `<sender> mentioned you in #channel`", async () => {
    const m = mk();
    await m.seed([{ id: GEN, name: "general" }]);
    m.set([{ id: GEN, name: "general", unread: 1, mentions: 0, last: "m1", preview: "lunch at one" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toEqual([{ title: "x in #general", body: "lunch at one" }]);
    m.tick(31_000);
    m.set([{ id: GEN, name: "general", unread: 2, mentions: 1, last: "m2", preview: "@you review?" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications.at(-1)).toEqual({ title: "x mentioned you in #general", body: "@you review?" });
  });

  it("a plain unread rise in a group notifies with the sender and channel name; a mention says so in the title", async () => {
    const m = mk();
    await m.seed([{ id: GEN, name: "backend-team", kind: "group" }]);
    m.set([{ id: GEN, name: "backend-team", kind: "group", unread: 4, mentions: 0, last: "m1", preview: "standup moved" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toEqual([{ title: "x in backend-team", body: "standup moved" }]);
    m.tick(31_000);
    m.set([{ id: GEN, name: "backend-team", kind: "group", unread: 5, mentions: 1, last: "m2", preview: "@you look" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications.at(-1)).toEqual({ title: "x mentioned you in backend-team", body: "@you look" });
  });

  it("notifyOnChannelMessages off keeps DMs and mentions but silences ordinary channel messages", async () => {
    const m = mk({ settings: { notifyOnChannelMessages: false } });
    await m.seed([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    m.set([{ id: GEN, unread: 3, last: "g1" }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
    m.tick(31_000);
    m.set([{ id: GEN, unread: 4, mentions: 1, last: "g2" }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1); // the mention
    m.tick(31_000);
    m.set([{ id: GEN, unread: 4, mentions: 1, last: "g2" }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, last: "d1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications.at(-1)!.title).toBe("Bob");
  });

  it("notifyOnMessages off silences everything", async () => {
    const m = mk({ settings: { notifyOnMessages: false } });
    await m.seed([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    m.set([{ id: GEN, unread: 2, last: "g1" }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, last: "d1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("a busy channel never hides a DM: DMs and channel traffic are rate limited separately", async () => {
    const m = mk();
    await m.seed([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    m.set([{ id: GEN, unread: 1, last: "g1", preview: "one" }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
    m.tick(3000);
    m.set([{ id: GEN, unread: 2, last: "g2", preview: "two" }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1); // channel traffic: one alert per 30s
    m.tick(3000);
    m.set([{ id: GEN, unread: 2, last: "g2" }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, last: "d1", preview: "ping" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(2);
    expect(m.orca.notifications[1].title).toBe("Bob");
    m.tick(3000);
    m.set([{ id: GEN, unread: 3, last: "g3", preview: "three" }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, last: "d1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(2); // still inside the 30s window
    m.tick(30_000);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(3); // the held-back channel message fires once its window opens
    expect(m.orca.notifications[2].body).toBe("three");
  });

  it("a DM and a channel message in the same pass: the DM is announced first", async () => {
    const m = mk();
    await m.seed([{ id: GEN }, { id: DM, kind: "dm", name: null, peer: "Bob" }]);
    m.set([{ id: GEN, unread: 1, last: "g1" }, { id: DM, kind: "dm", name: null, peer: "Bob", unread: 1, last: "d1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
    expect(m.orca.notifications[0].title).toBe("Bob");
  });

  it("sanitises the sender name and body of a channel alert", async () => {
    const m = mk();
    await m.seed([{ id: GEN, name: "ops\u0007\n" + "y".repeat(80) }]);
    m.set([{ id: GEN, name: "ops\u0007\n" + "y".repeat(80), unread: 1, last: "g1", preview: "line one\n\u001b[31mred" + "z".repeat(200) }]);
    await m.n.handle(ev());
    const { title, body } = m.orca.notifications[0];
    expect(/[\u0000-\u001f\u007f]/.test(title + body!)).toBe(false);
    expect(body!.length).toBeLessThanOrEqual(80);
    expect(title.length).toBeLessThanOrEqual(80);
  });

  it("nothing is announced when counts do not rise (your own messages are not unread), nor for other event kinds", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob", unread: 2, mentions: 2, last: "m1" }]);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 2, mentions: 2, last: "m2" }]);
    await m.n.handle(ev());
    await m.n.handle({ kind: "channel.created", resource_type: "channel", resource_id: DM });
    await m.n.handle({ kind: "task.event", resource_type: "task" });
    await m.n.handle(null);
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("the conversation the panel is showing never alerts, until the viewing window ends", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.n.markViewing(DM);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "m1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
    m.tick(61_000);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 2, last: "m2" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("marking a channel read resets its counts so the next message still alerts", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob", unread: 3, last: "m0" }]);
    m.n.markViewing(DM);
    m.tick(61_000); // no longer viewing, but the snapshot is caught up
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "m1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("at most one alert per 10 seconds, and a held-back alert is delivered by a later event", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }, { id: DM2, kind: "dm", peer: "Cy" }]);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }, { id: DM2, kind: "dm", peer: "Cy" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
    m.tick(3000);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }, { id: DM2, kind: "dm", peer: "Cy", unread: 1, last: "b1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1); // 3 s after the first: held back
    m.tick(8000);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(2);
    expect(m.orca.notifications[1].title).toBe("Cy");
  });

  it("the same message is never announced twice", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }]);
    await m.n.handle(ev());
    m.tick(20_000);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("turning notifyOnMessages off silences it and stays caught up", async () => {
    const m = mk({ settings: { notifyOnMessages: false } });
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
    m.orca.settings.notifyOnMessages = true;
    m.tick(20_000);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0); // nothing new since
  });

  it("viewers and manager preview are still notified (reading is allowed)", async () => {
    for (const opts of [{ role: "viewer" }, { role: "member", preview: true }]) {
      const m = mk(opts);
      await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
      m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }]);
      await m.n.handle(ev());
      expect(m.orca.notifications).toHaveLength(1);
    }
  });

  it("a failing fetch, a missing host call or odd data never throws or notifies", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.get.mockRejectedValueOnce(new Error("down"));
    await expect(m.n.handle(ev())).resolves.toBeUndefined();
    m.tick(3000);
    m.get.mockResolvedValueOnce({ not: "a list" } as never);
    await expect(m.n.handle(ev())).resolves.toBeUndefined();
    m.tick(3000);
    m.orca.available.delete("notifications.show");
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }]);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("events within 2 seconds collapse into one trailing refetch, and at most one fetch is in flight", async () => {
    vi.useFakeTimers();
    const m = mk();
    m.set([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.n.reset(UUID);
    await vi.advanceTimersByTimeAsync(0);
    m.tick(3000);
    m.get.mockClear();
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 1, last: "a1" }]);
    await m.n.handle(ev());
    expect(m.get).toHaveBeenCalledTimes(1);
    m.tick(500);
    await m.n.handle(ev());
    await m.n.handle(ev());
    expect(m.get).toHaveBeenCalledTimes(1); // throttled: a timer is waiting
    m.tick(2000);
    await vi.advanceTimersByTimeAsync(2100);
    expect(m.get).toHaveBeenCalledTimes(2);
  });

  it("switching workspace or signing out forgets the snapshot, so the next list only seeds", async () => {
    const m = mk();
    await m.seed([{ id: DM, kind: "dm", peer: "Bob" }]);
    m.n.reset(null);
    expect(m.n.sizes()).toEqual({ channels: 0, notified: 0 });
    m.set([{ id: DM, kind: "dm", peer: "Bob", unread: 5, last: "a1" }]);
    m.st.workspaceId = UUID;
    m.tick(3000);
    await m.n.handle(ev());
    expect(m.orca.notifications).toHaveLength(0);
  });
});
