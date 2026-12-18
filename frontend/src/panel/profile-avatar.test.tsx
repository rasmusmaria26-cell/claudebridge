import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ActorAvatar from "../components/ActorAvatar";
import { HERO_AVATARS } from "../lib/avatars";
import type { Agent, Overview, Task } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));
import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const makeSession = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  me: { id: "u-1", displayName: "Priya Nair", avatar: null },
  role: "member",
  workspaces: [{ id: W1, name: "Acme", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  servers: { local: "http://127.0.0.1:8010", hosted: null, current: "http://127.0.0.1:8010" },
  ...over,
});

function setup(over: Record<string, (input?: unknown) => unknown> = {}) {
  const handlers: Record<string, (input?: unknown) => unknown> = {
    "cb.session": () => makeSession(),
    "cb.queue": () => ({ items: [] as Task[], next_cursor: null }),
    "cb.agents": () => [] as Agent[],
    "cb.pulse": () => ({
      agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
      active_projects: 0,
      tasks_by_status: {},
      running_tasks: 0,
      pending_approvals: 0,
      running_workflows: 0,
      messages_last_24h: 0,
    }) as Overview,
    "cb.channels": () => [],
    "cb.projects": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.approvals": () => [],
    "cb.reminders": () => [],
    ...over,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = handlers[name];
    if (!fn) throw new PanelError("unknown_method", `no handler ${name}`);
    return fn(input);
  });
}

describe("ORCA profile hero avatars and human vs bot separation", () => {
  beforeEach(() => {
    h.request.mockReset();
  });

  it("renders humans as round circles and bots as rounded squares", () => {
    const { container } = render(
      <div>
        <ActorAvatar kind="user" name="Priya Nair" />
        <ActorAvatar kind="user" name="Rasmus" avatar="hero:star-shield" />
        <ActorAvatar kind="agent" name="alpha" />
      </div>,
    );
    const humanDefault = container.querySelector('[data-actor-kind="user"][data-avatar="default"]');
    const humanHero = container.querySelector('[data-actor-kind="user"][data-avatar="hero:star-shield"]');
    const bot = container.querySelector('[data-actor-kind="agent"]');

    expect(humanDefault).toHaveClass("rounded-full");
    expect(humanDefault).toHaveTextContent("PN");
    expect(humanHero).toHaveClass("rounded-full");
    expect(bot).toHaveClass("rounded-md");
  });

  it("lists 24 hero presets in More -> Profile picture, saves selection, resets, and locks in preview mode", async () => {
    let sess = makeSession();
    const calls: unknown[] = [];
    setup({
      "cb.session": () => sess,
      "cb.updateProfile": (input) => {
        calls.push(input);
        const b = input as { avatar?: string | null };
        sess = makeSession({ me: { id: "u-1", displayName: "Priya Nair", avatar: b.avatar ?? null } });
        return sess;
      },
      "cb.setPreview": (input) => {
        sess = makeSession({ previewManager: !!(input as { on: boolean }).on });
        return sess;
      },
    });

    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Profile picture/ }));

    const group = await screen.findByRole("group", { name: "Hero avatar presets" });
    expect(within(group).getAllByRole("button")).toHaveLength(HERO_AVATARS.length);
    expect(HERO_AVATARS).toHaveLength(24);

    await userEvent.click(within(group).getByRole("button", { name: "Crimson Visor" }));
    expect(await screen.findByText("Hero PFP saved")).toBeInTheDocument();
    expect(calls[0]).toEqual({ avatar: "hero:crimson-visor" });

    await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("Reset to default initials")).toBeInTheDocument();
    expect(calls[1]).toEqual({ avatar: null });

    await userEvent.click(screen.getByRole("button", { name: /Back/ }));
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Off" }));
    await userEvent.click(await screen.findByRole("button", { name: /Profile picture/ }));
    expect(await screen.findByText(/Turn off Preview as Manager/)).toBeInTheDocument();
    expect(within(await screen.findByRole("group", { name: "Hero avatar presets" })).getByRole("button", { name: "Crimson Visor" })).toBeDisabled();
  });
});
