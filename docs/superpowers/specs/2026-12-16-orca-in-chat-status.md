# "In chat" status (purple)

When the other person has THIS conversation open right now, their status reads **In chat** (purple dot/text) instead of Online (green). Stateless, like typing: nothing is stored.

## Backend
- `POST /channels/{channel_id}/viewing` body `{ "state": "viewing" | "left" }` → `204`. Any role that can see the conversation (viewers included, it is read-level); non-participants / unknown channel `404`. Agents may call it too. No DB row, no audit.
- Event over `/api/v1/ws`: `{kind:"channel.viewing", resource_type:"channel", resource_id:<channel id>, data:{actor:{kind,id,name}, state}}`. Public channels: workspace members; groups/DMs: participants only (audience), exactly like `channel.typing`.

## Worker
- `cb.setViewing` `{channelId, state}` → `{ok:boolean}`. Allowed for every role (also viewers and manager preview), best effort: upstream errors are swallowed and return `{ok:false}`. Validate uuid + state. Whitelist `POST /channels/${string}/viewing`. The notifier ignores `channel.viewing`.

## Panel
- While a thread is open and the panel is visible: send `viewing` on open and every 20s, `left` on close/back/unmount/hidden. (Skip when signed out.)
- Track other people's `channel.viewing` events per channel with a 45s TTL (a missed `left` self-heals). Own events (actor id == me) are ignored.
- Presence text/colour in the DM header, group/channel header and DM rows in the chat list: **In chat** in purple (violet) when the peer is viewing this conversation; otherwise Online (green) / Last seen (muted). For groups: "N in chat" in purple when anyone else is in it, else "N online". Purple dot for the chat-list row only when the peer is in that same conversation.
- Not sent for viewer-less/read-only? NO: viewers and manager preview DO send it (it is read-level).
