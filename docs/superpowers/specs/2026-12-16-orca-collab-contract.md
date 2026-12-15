# ORCA collaboration features — API / handler / event contract

Builds on `2026-12-15-orca-messaging-contract.md`. Backend, worker and panel are built against this file.
All routes are under `/api/v1`, workspace-scoped, non-members get `404`. Timestamps are ISO-8601 UTC.

## Snippet object (messages)
`Snippet = { file_path: string(1..500), start_line?: int>=1, end_line?: int>=start_line, language?: string(<=32, [A-Za-z0-9_+#.-]), code: string(1..8000) }`
- `POST /channels/{id}/messages` body gains optional `snippet`. `text` may be `""` only when a `snippet` is present.
- `ChannelMessageOut` gains `snippet: Snippet | null`. Never put code in audit/event payloads.

## Typing / processing
- `POST /channels/{id}/typing` body `{ "state": "typing" | "processing" | "stopped" }` → `204`. Writers only (member+, agents); a viewer gets `403 forbidden`; non-participants `404`. No DB row.
- Event over `/api/v1/ws`: `{kind:"channel.typing", resource_type:"channel", resource_id:<channel id>, data:{actor:{kind:"user"|"agent", id, name}, state}}`.
  Delivered only to the channel's participants (public channel: workspace members). The sender is not excluded server-side; clients ignore their own `actor.id`.
- MCP: `set_channel_typing(channel_id, state)`.

## Read receipts
- `GET /channels/{id}/messages` response gains `readers: [{kind:"user"|"agent", id, name, last_read_at}]` — other participants (caller excluded) that have a read cursor. A participant has seen every message with `created_at <= last_read_at`.

## Reminders (personal; any role incl. viewer; only the owner ever sees them)
`Reminder = { id, resource_type: "channel_message"|"task"|"approval", resource_id, channel_id: uuid|null, note: string|null (<=200), remind_at, status: "pending"|"fired"|"dismissed", fired_at: ts|null, created_at }`
- `POST /reminders` body `{ workspace_id?, resource_type, resource_id, channel_id?, note?, remind_at }` → `201 Reminder`. `remind_at` must be in the future and within 366 days; the resource must be visible to the caller (else `404`); `channel_id` is required for `channel_message`.
- `GET /reminders?workspace_id=&status=` (`status`: `pending|fired|dismissed|active`; default `active` = pending+fired) → `Reminder[]` ordered by `remind_at`.
- `POST /reminders/{id}/dismiss` → `Reminder` (owner only, else `404`).
- Event when due: `{kind:"reminder.due", resource_type:"reminder", resource_id:<reminder id>, data:{}}`, delivered only to the owner (audience-restricted).

## Scheduled messages
`Scheduled = { id, channel_id, text, snippet|null, in_reply_to_id|null, send_at, status:"pending"|"sent"|"cancelled"|"failed", error: string|null, created_at, sent_at|null }`
- `POST /channels/{id}/schedule` body `{ text, snippet?, in_reply_to_id?, send_at }` → `201 Scheduled`. Writers only (viewer `403`), `send_at` future and within 366 days.
- `GET /channels/{id}/scheduled` → caller's own `pending` and `failed` items for that channel.
- `DELETE /scheduled-messages/{id}` → `200 Scheduled` (cancelled). Owner only while `pending`; otherwise `404` / `409 conflict`.
- At `send_at` a dispatcher posts through `channel_service.post_message` (normal mention resolution, audit, events).

## Worker handlers (`cb.*`, all inputs validated in `validate.ts`, endpoints whitelisted in `upstream.ts`)
| Handler | Params | Gate |
|---|---|---|
| `cb.sendChannelMessage` | existing + `snippet?` | writer, not preview |
| `cb.setTyping` | `{channelId, state}` | writer, not preview; failures swallowed (best effort, returns `{ok}`) |
| `cb.createReminder` | `{resourceType, resourceId, channelId?, note?, remindAt}` | any role, **not preview** |
| `cb.reminders` | `{status?}` | any role |
| `cb.dismissReminder` | `{id}` | any role, **not preview** |
| `cb.scheduleMessage` | `{channelId, text, snippet?, inReplyToId?, sendAt}` | writer, not preview |
| `cb.scheduledMessages` | `{channelId}` | any role |
| `cb.cancelScheduledMessage` | `{id}` | writer, not preview |
| `cb.openFile` | `{path, line?}` | any role (local, read-only on ClaudeBridge) |

`cb.openFile`: path must be relative, no `..`, no absolute/drive/UNC, ≤ 500 chars. Resolves the target workspace with `workspace.readContext` (focused workspace; else `workspace.list` if exactly one) then `editor.open {workspaceId, path}`. Returns `{opened:true}` or `{opened:false, reason:"no_workspace"|"unavailable"}`; never throws on host failure. `editor.open` needs the `workspace:write` capability (the narrowest ORCA offers; it is worker-surface only).

## Notifications (`notify.ts`)
Settings `notifyOnApprovals`, `notifyOnReminders` (boolean, default true).
- Approvals: event `approval.requested`; refetch pending approvals over REST, announce unseen ones (dedupe by id, rate-limited, truncated sanitized text). Never for viewer/preview.
- Reminders: event `reminder.due`; refetch `GET /reminders?status=fired`, announce unseen ids. Allowed for viewers; muted in preview? No — reminders are personal, announce regardless of preview.
- `notifyOnMessages` ignores messages whose sender is the signed-in user.
