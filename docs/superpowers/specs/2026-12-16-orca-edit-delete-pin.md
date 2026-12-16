# Edit / delete own messages, pin messages, and the new hover bar

## Backend (`/api/v1`)
- Migration `0013`: `messages.edited_at`, `messages.deleted_at`, `messages.pinned_at`, `messages.pinned_by_user_id`, `messages.pinned_by_agent_id` (all nullable).
- `ChannelMessageOut` gains: `edited_at: datetime|null`, `deleted: bool`, `pinned: {at: datetime, by: string}|null`.
  A deleted message is a tombstone: `text:""`, no snippet, no mentions, no reactions, `deleted:true`; it keeps its place so replies stay ordered.
- `PATCH /channels/{channel_id}/messages/{message_id}` body `{text}` → `200 ChannelMessageOut`. Only the author (user or agent) may edit their own message; writers only; deleted -> `404`; someone else's message -> `403`. Same text limits as posting (text may be empty only when the message has a snippet). Sets `edited_at`; mentions are re-resolved but no new inbox delivery/alert is created.
- `DELETE /channels/{channel_id}/messages/{message_id}` → `204`. Author only (`403` otherwise), writers only, idempotent on already-deleted (`204`). Clears content/snippet/mentions, removes reactions and pin, sets `deleted_at`.
- `POST /channels/{channel_id}/messages/{message_id}/pin` body `{on: bool}` → `200 ChannelMessageOut`. Writers (member+, agents) of the conversation can pin/unpin any non-deleted message; viewers `403`; max 20 pins per channel (`409`/`422` over). Idempotent.
- `GET /channels/{channel_id}/pins` → `200 ChannelMessageOut[]`, newest pin first. Read level (viewers allowed); non-participants `404`.
- Events (ids only, never text): `channel.message_edited`, `channel.message_deleted`, `channel.pinned` with `resource_type:"channel"`, `resource_id:<channel id>`, `data:{message_id}`; private conversations are audience-scoped. Audit rows (ids only) for edit, delete, pin/unpin. None of these raise a desktop alert.

## Worker (`orca-plugin/worker/`)
- `cb.editMessage {channelId, messageId, text}` → ChannelMessageOut; `cb.deleteMessage {channelId, messageId}` → `{ok:true}`; `cb.pinMessage {channelId, messageId, on}` → ChannelMessageOut; `cb.pinnedMessages {channelId}` → ChannelMessageOut[] (readable by every role).
- Edit/delete/pin require a writer role and are blocked in manager preview. Validate uuids, `text` (same rule as sending: 1..N chars as in the existing send parser, trimmed), `on` boolean.
- Whitelist: `PATCH /channels/${string}/messages/${string}`, `DELETE /channels/${string}/messages/${string}` (extend the AllowedDelete / delete helper), `POST /channels/${string}/messages/${string}/pin`, `GET /channels/${string}/pins`.
- The notifier ignores the three new events.

## Panel (`frontend/src/panel/`)
- **New hover bar** replaces the "React" button: hovering/focusing a message shows ONE floating row **above** the bubble with the 6 quick emoji (👍 ❤️ 😂 😮 😢 🙏) directly clickable plus a "+" opening the existing emoji picker popover (no separate "React" button, no extra click). Under the bubble show the text actions row: **Reply, Copy, Remind me** (and, for own messages, **Edit, Delete**; for writers **Pin / Unpin**), compact, wrapping, never overflowing 220px. Quick emoji row hidden for viewers/preview; Remind obeys existing `canRemind`.
- **Edit**: inline textarea in the bubble (Save / Cancel, Enter saves, Esc cancels); shows `(edited)` muted label after the time. Optimistic with rollback + error text.
- **Delete**: own messages only, with an inline "Delete this message? Delete / Cancel" confirm; shows tombstone "This message was deleted" (muted italic), no actions.
- **Pin**: pinned messages show a 📌 "Pinned" mark; the thread header gets a compact "📌 N pinned" button that toggles a panel listing pins (sender, short text, click scrolls to the message if loaded); unpin from there or the message row. Viewers see pins (read-only).
- Events `channel.message_edited|message_deleted|channel.pinned` refresh the open thread (reuse the chat-event debounce). Viewer/preview: no edit/delete/pin controls. Every state fits 220px with `scrollWidth <= clientWidth`.
- Update mockClient with these handlers; existing reaction tests must be adapted to the new bar (emoji clickable directly).
