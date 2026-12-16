# Chat polish: alerts for every message, bubbles, compact composer, presence

## Presence (backend, additive)
- `users.last_seen_at` (timestamptz, nullable). Bumped (throttled to once per 30s per user) by the dashboard WebSocket `ping` text frames and by any authenticated user request.
- `GET /channels/directory` rows gain `last_seen_at: ts|null` and `online: bool`:
  - users: `online` = `last_seen_at` within the last 90s.
  - agents: `last_seen_at` = last heartbeat, `online` = heartbeat within the last 90s.
- Visible to every member of the workspace (same audience as the directory). No other endpoint exposes presence.

## Worker (`orca-plugin/worker/`)
- `realtime.ts`: while the WebSocket is open, send the text frame `ping` every 30s (the backend answers `pong` and records presence); stop on close/reset. This is what keeps the user "online".
- `cb.directory` and the `directory` inside `cb.channelMessages` pass `last_seen_at` and `online` through (types only; no new handler).
- Notifications: `createMessageNotifier` now alerts for EVERY new message from someone else (DMs, mentions, groups and public channels) except the conversation currently being viewed and the user's own messages. Keep dedupe, rate limit, sanitised/truncated preview. DM/mention alerts are never throttled out by channel noise: a per-channel cap is fine. Setting `notifyOnMessages` keeps its key; update its title/description to "Notify on new messages". Add `notifyOnChannelMessages` (boolean, default true): when false, only DMs and mentions alert.

## Panel (`frontend/src/panel/`, 220px)
- Thread layout: the thread is a flex column that fits the panel viewport; ONLY the message list scrolls; the composer (message box, emoji, code, later, send) stays pinned at the bottom and always visible. Compact the composer: one-row textarea (auto-grow to max ~3 lines), a single action row.
- Bubbles: my messages right-aligned (accent bubble), others left-aligned (neutral bubble, sender name + avatar on the first message of a run). Bubbles `max-w-[85%]`, `break-words`, never overflow 220px. Keep reply/copy/remind actions, snippet cards, receipts.
- Presence: DM header shows a coloured dot + "Online" or "Last seen 5m ago"; group/channel header shows "N online" when known; DM rows in the chat list show the dot. Refresh the directory about every 60s while a thread is open (no tight polling).
