# Message reactions (Teams / WhatsApp style)

## Backend (`/api/v1`)
- Table `message_reactions` (message_id, user_id | agent_id, emoji, created_at); one row per (participant, emoji, message).
- `ChannelMessageOut` gains `reactions: Reaction[]`, ordered by first use:
  `Reaction = { emoji: string, count: int, reacted_by_me: bool, by: string[] }` (`by` = up to 10 display names, tooltip only).
- `POST /channels/{channel_id}/messages/{message_id}/react` body `{ "emoji": "👍", "on": true|false }` → `200 Reaction[]` (the message's new reaction list). Idempotent: adding twice or removing a missing reaction is a no-op.
  - Writers only (member+, agents); a viewer gets `403`; non-participants / unknown message `404`.
  - `emoji`: 1–16 characters, no ASCII letters/digits/whitespace/control characters. At most 20 distinct emoji per message.
- Event over `/api/v1/ws`: `{kind:"channel.reaction", resource_type:"channel", resource_id:<channel id>, data:{message_id}}`; private conversations deliver only to their participants. Ids only, no emoji text, no audit row.

## Worker
- `cb.reactToMessage` `{channelId, messageId, emoji, on}` → the new `Reaction[]`. Writer role required; blocked in manager preview. Validate: uuids, emoji per the rule above, `on` boolean. Whitelist `POST /channels/${string}/messages/${string}/react`.
- Reactions arrive inside `cb.channelMessages` items (pass-through, no change needed beyond types/tests).

## Panel
- Hovering (or focusing) any message shows a small "React" button in its action row. It opens a one-row quick bar (👍 ❤️ 😂 😮 😢 🙏) plus a "+" that opens the existing emoji picker in a popover; picking toggles that reaction on the message.
- Reaction chips (emoji + count) sit under the bubble (left for others, right for mine); mine are highlighted; click toggles; tooltip lists names; wrap, never overflow 220px.
- Optimistic update, rolled back on error. Viewer / Preview as Manager: chips visible and read-only, no React button.
- `channel.reaction` events refresh the open thread (reuse the existing chat-event debounce); they never raise a desktop notification.
