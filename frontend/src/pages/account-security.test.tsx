import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { tokenStore } from "../services/api";
import { renderApp, status, type Handler } from "../test/harness";

const routes: Record<string, Handler> = {
  "GET /workspaces/ws-1/members": () => [{ user_id: "u1", email: "ann@example.com", display_name: "Ann", role: "owner" }],
  "GET /agents": () => [],
  "GET /projects": () => [],
  "GET /workspaces/ws-1/invites": () => [],
  "GET /hosts": () => [],
};

async function fill(current: string, next: string, confirm: string) {
  const form = await screen.findByRole("form", { name: "Change password" });
  await userEvent.type(within(form).getByLabelText("Current password"), current);
  await userEvent.type(within(form).getByLabelText("New password"), next);
  await userEvent.type(within(form).getByLabelText("Confirm new password"), confirm);
  return form;
}

describe("Settings: account security", () => {
  it("changes the password, adopts the new tokens and stays signed in", async () => {
    let body: any = null;
    const { api } = await renderApp("/settings", {
      ...routes,
      "POST /auth/change-password": (r) => {
        body = r.body;
        return { access_token: "new-at", refresh_token: "new-rt", token_type: "bearer", expires_in: 900 };
      },
    });
    const form = await fill("old-password-1", "a-new-passphrase-9", "a-new-passphrase-9");
    await userEvent.click(within(form).getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("status")).toHaveTextContent(/Password changed/);
    expect(body).toEqual({ current_password: "old-password-1", new_password: "a-new-passphrase-9" });
    expect(tokenStore.access).toBe("new-at");
    expect(localStorage.getItem("claudebridge.refresh")).toBe("new-rt");
    expect(api.count("POST", "/auth/logout-all")).toBe(0);
    expect(screen.getByLabelText("Current password")).toHaveValue(""); // fields are cleared
  });

  it("blocks short or mismatching passwords before calling the server", async () => {
    const { api } = await renderApp("/settings", routes);
    const form = await fill("old-password-1", "short", "other");
    expect(within(form).getByRole("button", { name: "Change password" })).toBeDisabled();
    expect(screen.getByText(/at least 12 characters/i, { selector: "p.text-warn" })).toBeInTheDocument();
    expect(screen.getByText(/do not match/i)).toBeInTheDocument();
    expect(api.count("POST", "/auth/change-password")).toBe(0);
  });

  it("a wrong current password shows an error and does not sign the user out", async () => {
    const { api } = await renderApp("/settings", {
      ...routes,
      "POST /auth/change-password": () => status(401, { error: { code: "invalid_credentials", message: "Current password is incorrect" } }),
    });
    const form = await fill("wrong-password", "a-new-passphrase-9", "a-new-passphrase-9");
    await userEvent.click(within(form).getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your current password is incorrect.");
    expect(tokenStore.access).not.toBeNull(); // still signed in
    expect(api.count("POST", "/auth/refresh")).toBe(1); // only the initial session restore, no retry loop
    expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
  });

  it("shows how long to wait on a 429 with Retry-After", async () => {
    await renderApp("/settings", {
      ...routes,
      "POST /auth/change-password": () => ({
        __status: 429,
        __headers: { "Retry-After": "45" },
        body: { error: { code: "rate_limited", message: "Too many sign-in attempts. Try again later." } },
      }),
    });
    const form = await fill("x-password-1", "a-new-passphrase-9", "a-new-passphrase-9");
    await userEvent.click(within(form).getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 45 seconds");
  });

  it("signs out everywhere only after confirmation, then clears auth and returns to login", async () => {
    const { api } = await renderApp("/settings", {
      ...routes,
      "GET /auth/config": () => ({ signup_enabled: false, invite_code_required: false }),
      "POST /auth/logout-all": () => status(204),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Sign out all devices" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    expect(api.count("POST", "/auth/logout-all")).toBe(0); // nothing yet: this is only the confirm step
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.count("POST", "/auth/logout-all")).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "Sign out all devices" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Sign out everywhere" }));
    await waitFor(() => expect(api.count("POST", "/auth/logout-all")).toBe(1));
    await waitFor(() => expect(localStorage.getItem("claudebridge.refresh")).toBeNull());
    expect(tokenStore.access).toBeNull();
    expect(await screen.findByRole("button", { name: /sign in/i })).toBeInTheDocument(); // login screen
  });
});
