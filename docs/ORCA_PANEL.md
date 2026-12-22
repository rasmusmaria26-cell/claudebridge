# ClaudeBridge panel for ORCA

A native ORCA plugin that puts ClaudeBridge in ORCA's right sidebar: review and approve tasks, watch live agents, and give a
manager a read-only team view. Design: `docs/superpowers/specs/2026-12-14-orca-panel-plugin-design.md`.

The plugin has two parts:

* a **panel** (the UI you see; it has no network access), and
* a **trusted worker** (a small Node process that signs in, holds the tokens, talks to the ClaudeBridge server and pushes live
  updates to the panel). The worker runs with your user's privileges once you approve it, so read the
  [security notes](SECURITY.md#orca-panel-plugin-trusted-worker) before you approve it.

Requires ORCA 1.4.291 or newer (plugin API 1, which is Alpha) and Node 20+ to build.

## Build it (and rebuild after every `git pull`)

Build outputs are git-ignored, so a fresh clone or a `git pull` that touched the plugin needs these steps:

```bash
cd orca-plugin && npm install && npm run build        # bundles worker.mjs
cd ../frontend && npm install && npm run build:panel   # builds the panel into orca-plugin/panel/
cd ../orca-plugin && npm run package                   # stages orca-plugin/dist/ (manifest + worker + panel only)
```

Load **`orca-plugin/dist/`**, not `orca-plugin/`. The source folder contains `node_modules` (about 60 MB), which is over ORCA's
50 MB plugin limit for `orca plugin inspect` and installs, and you would be approving files that never ship. `dist/` is about
400 KB and is exactly what ORCA hashes and what you approve.

Check it before loading:

```bash
orca plugin validate orca-plugin/dist
orca plugin check orca-plugin/dist
orca plugin inspect orca-plugin/dist      # lists the access it asks for, and the content hash
```

Tests: `cd orca-plugin && npm test` (worker) and `cd frontend && npx vitest run src/panel` (panel).

## Install in ORCA

1. ORCA → Settings → Plugins → **Turn on plugins**.
2. Add `orca-plugin/dist/` under **Development folders** (or run `orca plugin dev load orca-plugin/dist`).
3. Review the access list and approve. The plugin asks for:

   | Capability | Why |
   |---|---|
   | `secrets:own` | keeps the refresh token in the OS keyring |
   | `storage:own` | remembers the chosen workspace and manager-preview switch |
   | `settings:own` | the server address(es) |
   | `notifications:show` | a desktop alert when a task needs review (setting "Notify when a task needs review") |
   | `workspace:read` | reads only the current repo name and branch, to show which tasks match where you are working |
   | `workspace:write` | used only to open a file in ORCA when you click a code snippet's file name in chat (`editor.open`); nothing else calls it |

4. Open the **ClaudeBridge** panel in the right sidebar.

After you rebuild, reload with `orca plugin dev reload` (or `orca plugin dev watch orca-plugin/dist` while developing; re-run
`npm run package` first). If the content changed, ORCA asks you to approve again.

## Publishing a release (ORCA plugin directory)

The plugin is published from a **separate public repository that holds only the built output**, so this monorepo never
commits bundles (`worker.mjs`, `panel/`, `dist/` and `.release/` stay git-ignored). ORCA indexes a public GitHub repo with the
`orca-plugin` topic and a `v<version>` tag.

Release repo root (exactly this, enforced by the script): `orca-plugin.json`, `worker.mjs`, `panel/`, `LICENSE`, `README.md`.
`LICENSE` and `README.md` come from `orca-plugin/release/`; the rest is a copy of `dist/`.

```bash
# 1. bump "version" in orca-plugin/orca-plugin.json (and package.json), commit it
# 2. build and verify
cd frontend && npm run typecheck && npm test && npm run build:panel
cd ../orca-plugin && npm run typecheck && npm test && npm run build && npm run package
orca plugin validate dist --json && orca plugin check dist --json && orca plugin inspect dist --json
# 3. stage + validate the exact release folder (safe: writes only orca-plugin/.release/, prints files, grants and hash)
npm run release:stage
# 4. publish (PUBLIC; uses your own git and gh login; needs the exact confirmation string)
node scripts/publish.mjs --publish --confirm rasmusmaria26-cell/claudebridge-orca-plugin@v<version>
```

Step 4 creates the repository if needed, pushes `main`, creates and pushes the annotated tag `v<version>`, and adds the
`orca-plugin` topic. It refuses an existing tag, a stale `dist/`, files other than the five root entries, fonts, binaries or
anything that looks like a secret. Check the listing at `https://www.onorca.dev/plugins/rasmusmaria26-cell/claudebridge-orca-plugin`
and verify with `orca plugin install rasmusmaria26-cell/claudebridge-orca-plugin@v<version>` (ORCA asks for approval because the
plugin runs a trusted worker; do not pass `--approve` without reading the grants). Rehearse without GitHub:
`node scripts/publish.mjs --publish --no-gh --remote <path-to-a-local-bare-repo> --confirm ...`.

## Chat (channels, groups and direct messages)

The panel's **Chat** tab (with the unread total) lists public **channels** (`#general` exists in every workspace), private **team groups**
and **direct messages** with teammates and AI agents (`claude`, `codex`, `agy`). **+ New** creates a channel or group (name, public or private,
optional project, invited teammates and bots) or opens a DM. In a conversation you can reply to a message, copy it and `@mention` people, bots or
`@channel` (type `@` for the picker). New messages arrive live; the conversation is marked read while you look at it.

* Viewers and **Preview as Manager** see conversations read-only: no **+ New**, no compose box.
* Desktop alerts (setting **Notify on direct messages and mentions**, on by default) fire for a new DM or an `@mention`, not for the
  conversation you are looking at, and at most once every 10 s.
* Agents in terminals use the same chat through the MCP tools `list_channels`, `get_channel_messages`, `post_to_channel` and `get_mentions`,
  and the Claude Code hook shows new mentions on the next prompt.
* Contract and rules: `docs/superpowers/specs/2026-12-15-orca-messaging-contract.md`; threat notes: `docs/SECURITY.md` ("Team chat").

## Sign in

The sign-in form has a **Local | Hosted** switch:

* **Local** signs in to `http://127.0.0.1:8010` (the dev backend from the README). No address to type.
* **Hosted** takes your server's `https://` address once and remembers it (also editable under the plugin settings,
  "Hosted ClaudeBridge server URL"). The form opens on whichever server you used last.

**First time here? Create an account in the panel.** Choose **New here? Create an account**, enter your name, email and a 12+ character
password (plus an invite code only if the server requires one). The panel asks the server which fields it needs (`GET /auth/config`)
each time you change the server, shows a clear message when sign-ups are closed, creates the account and signs you in. The password is
used once and never stored. **Have an invite?** still joins an existing workspace by link or token.

The **Hosted** tab starts blank on purpose: click **Use the official hosted server** to fill in
`https://claudebridge-backend-sg.onrender.com`, or type your own server. Nothing is sent to a server you did not choose.

Only `https://` is accepted for a hosted server; `http://` works for `localhost` and `127.0.0.1` only. A server address with
credentials, a query string or a fragment is refused. Use the email and password you use for the dashboard.

If you belong to several workspaces, pick one; the choice is remembered.

### Managers (read-only)

Invite the manager to your workspace with the **viewer** role. When they sign in they get the team view and the worker refuses
every write, whatever the panel shows. Members and admins can switch on **manager preview** to see exactly what a viewer sees;
a viewer cannot switch it off.

## Hosted server notes

A free-tier host can sleep, so the first request after a pause may take up to a minute. The panel shows "reconnecting" and
recovers by itself. See `docs/DEPLOYMENT.md` for the Render + Supabase setup.

## Troubleshooting

| Symptom | What to try |
|---|---|
| Panel is blank or says the plugin is not running | `orca plugin list`, then `orca plugin logs local.claudebridge` |
| "reconnecting" stays on | The server is unreachable or asleep: open `<server>/api/v1/health` in a browser. The panel retries with backoff. |
| Signed out unexpectedly | The refresh token expired (14 days) or was revoked; sign in again. |
| "memory-only" warning | The OS keyring is unavailable. You stay signed in until ORCA restarts, then must sign in again. |
| `plugin exceeds the 52428800-byte limit` | You pointed ORCA at `orca-plugin/`; load `orca-plugin/dist/` instead. |
| Old behaviour after a change | Re-run the three build steps, then `orca plugin dev reload`. |
| Two ClaudeBridge panels | An old throwaway `claudebridge-smoke` dev folder is still loaded; unload it (below). |

### Unloading an old development plugin

```bash
orca plugin list                                    # find the plugin key
orca plugin dev unload <folder-or-plugin-key>       # removes the development folder from ORCA
```

or Settings → Plugins → Development folders → remove the entry. Unloading does not delete the folder on disk.

## Manual test (against the local backend)

Record the date and result here after running it.

1. Sign in as a **member**: queue shows submitted tasks; approve one; it moves to completed in the dashboard.
2. Sign in as a **viewer**: team view only, no action buttons; calling a write handler is refused
   (`orca plugin dev request local.claudebridge cb.review ...` returns a permission error).
3. Stop the backend: the panel shows "reconnecting". Start it again: the panel recovers and refetches.
4. Switch Local ↔ Hosted, sign out and back in: the address is remembered.

Results: _not yet recorded._

## Collaboration add-ons

Code snippets (`{}` in the composer; click the file to open it in ORCA's editor), typing/"processing" indicators, "Seen by" receipts,
**Remind me** (30m / 2h / tomorrow 9:00) and **Schedule send**, plus desktop alerts for approvals and due reminders
(`notifyOnApprovals`, `notifyOnReminders`). Contract: `docs/superpowers/specs/2026-12-16-orca-collab-contract.md`.
