import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { HERO_AVATARS } from "../lib/avatars";
import { ME, renderApp, type Handler } from "../test/harness";

const routes: Record<string, Handler> = {
  "GET /workspaces/ws-1/members": () => [{ user_id: "u1", email: "ann@example.com", display_name: "Ann", role: "owner", avatar: null }],
  "GET /agents": () => [],
  "GET /projects": () => [],
  "GET /workspaces/ws-1/invites": () => [],
  "GET /hosts": () => [],
};

describe("Settings: profile hero avatar picker", () => {
  it("shows 24 hero presets, updates profile avatar via PATCH /auth/profile, and resets", async () => {
    let avatar: string | null = null;
    const bodies: unknown[] = [];
    await renderApp("/settings", {
      ...routes,
      "GET /auth/me": () => ({ ...ME, user: { ...ME.user, avatar } }),
      "PATCH /auth/profile": (r) => {
        bodies.push(r.body);
        avatar = (r.body as { avatar: string | null }).avatar ?? null;
        return { ...ME.user, avatar };
      },
    });

    const group = await screen.findByRole("group", { name: "Hero avatar presets" });
    expect(within(group).getAllByRole("button")).toHaveLength(HERO_AVATARS.length);

    await userEvent.click(within(group).getByRole("button", { name: "Star Shield" }));
    expect(await screen.findByText("Profile picture updated.")).toBeInTheDocument();
    expect(bodies[0]).toEqual({ avatar: "hero:star-shield" });

    await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("Reset to default colored initials.")).toBeInTheDocument();
    expect(bodies[1]).toEqual({ avatar: null });
  });
});
