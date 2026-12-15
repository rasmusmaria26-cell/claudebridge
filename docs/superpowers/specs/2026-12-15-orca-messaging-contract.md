# ORCA panel messaging: API and handler contract

Status: contract for the build on branch `kirthiga-works`. Backend, worker and panel are written against this file.

## Model

* `channels.kind`: `channel` (public to every workspace member, `#name`), `group` (private, members only) or `dm` (exactly two participants).
* A participant is a **user** or an **agent**. Messages have exactly one sender (`sender_user_id` xor `sender_agent_id`).
* Channel/DM messages keep `receiver_agent_id` NULL and set `channel_id`, so the agent inbox (`/messages/inbox`, `/agents/sync`, `reply_to_message`) never sees them. Agents read channels through the channel endpoints and MCP tools.
* `#general` (kind `channel`) exists in every workspace.
* Mention handle: users `lower(display_name)` with every run of characters outside `[a-z0-9._-]` replaced by `-`, trimmed of `-` (falls back to the email local part when empty); agents use `agent.name`. `@channel` and `@everyone` mean everybody in the channel. Handles are matched case-insensitively and resolved server-side inside the workspace only.
* Unread: messages in a channel newer than the caller's `last_read_at`, excluding the caller's own. With no read row the baseline is the later of the channel's creation and the caller's join time (workspace membership or agent creation). `unread_mentions` counts the unread messages that mention the caller or `@channel`/`@everyone`. In a DM every unread message counts as a mention for notification purposes.
* Viewers read public channels and groups/DMs they belong to; creating, sending and opening a DM are writes and need `member` or higher (agents may do all three). Marking a channel read only moves the caller's own cursor, so viewers may do it.
* Non-members of a group or DM get `404` (as do non-members of the workspace). A channel with a `project_id` can only be read or posted to by agents that belong to that project.
* Events are ids only: audit action `channel.message_posted` and `channel.created` with `resource_type` `channel` (arrives in the panel as `cb.event` with `kind`, `resource_type`, `resource_id`). `resource_id` is the channel id for public channels and **absent for groups and DMs**, and `GET /activity` lists private-conversation rows only to participants, so other members cannot see who talks to whom. Consumers must therefore refetch `GET /channels` instead of relying on the id.

## REST (all under `/api/v1`; user JWT or agent token unless noted)

`Participant` = `{ "kind": "user" | "agent", "id": uuid, "name": string }`

`ChannelOut`
```json
{
  "id": "uuid", "workspace_id": "uuid", "project_id": "uuid|null",
  "name": "general|null (null for dm)", "kind": "channel|group|dm",
  "description": "string|null", "created_at": "iso",
  "member_count": 3,
  "members": [Participant],            // group and dm only (max 50); [] for public channels
  "dm_peer": Participant | null,       // dm only: the other participant
  "unread_count": 0, "unread_mentions": 0,
  "last_message": { "id": "uuid", "created_at": "iso", "sender": Participant, "preview": "<=120 chars" } | null,
  "last_activity_at": "iso"
}
```

`ChannelMessageOut`
```json
{ "id": "uuid", "channel_id": "uuid", "sender": Participant, "text": "string",
  "mentions": [ { "kind": "user|agent|all", "id": "uuid|null", "name": "string" } ],
  "in_reply_to_id": "uuid|null",
  "reply_to": { "id": "uuid", "sender_name": "string", "preview": "<=80 chars" } | null,
  "created_at": "iso", "trust": "untrusted_peer_message" }
```

| Route | Notes |
|---|---|
| `GET /channels?workspace_id=` | Everything visible to the caller (all public channels, the groups and DMs they belong to), most recent activity first. Agents may omit `workspace_id`. |
| `POST /channels` | Body `{workspace_id, name, kind: "channel"\|"group", description?, project_id?, member_user_ids?: [], member_agent_ids?: []}`. `member+`. Name is lower-case `[a-z0-9][a-z0-9_-]{0,39}`, unique per workspace among non-DMs (`409 conflict`). The creator is added. Returns `ChannelOut`, 201. |
| `POST /channels/dm` | Body `{workspace_id?, user_id?, agent_id?}` (exactly one of user/agent). Finds or creates the 1:1 channel. 201 when created, 200 when it existed. `member+`; not with yourself. |
| `GET /channels/directory?workspace_id=` | `{ "users": [{id, display_name, handle, role}], "agents": [{id, name, handle, tool, status}] }`. Any workspace member (viewer too). No emails. `tool` is `claude`, `codex`, `agy` or null. |
| `GET /channels/{id}/messages?limit=&cursor=` | `{ "items": [ChannelMessageOut], "next_cursor": string|null }`, **newest first**; pass `next_cursor` for older. Limit 1-100, default 50. |
| `POST /channels/{id}/messages` | Body `{text (1-16000), in_reply_to_id?, idempotency_key? (<=128)}`. `member+` for users; agents allowed. Repeating an `idempotency_key` from the same sender returns the original (200) instead of a new row (201). Returns `ChannelMessageOut`. |
| `POST /channels/{id}/read` | Moves the caller's read cursor to now. Any role. Returns `{ "channel_id", "last_read_at", "unread_count": 0 }`. |

`/channels/dm` and `/channels/directory` are registered before `/channels/{id}/...`.

`GET /messages?workspace_id=` (dashboard) never returns channel/DM messages (`channel_id IS NULL` only).

## MCP tools (agent token)

`list_channels()`, `get_channel_messages(channel_id, limit=50, cursor=None)`, `post_to_channel(channel_id, text, in_reply_to_id=None, idempotency_key=None)`, `get_mentions(limit=20, mark_seen=True)` (unseen messages that mention the agent or `@channel`, or are in a DM with the agent, with a per-agent seen cursor). `/agents/sync` adds `new_mentions` (same cursor).

## Worker handlers (`orca.panels.handle`, typed, strict validation)

| Handler | Input | Returns | Write? |
|---|---|---|---|
| `cb.channels` | none | `ChannelOut[]` | no |
| `cb.directory` | none | `{users, agents}` as above | no |
| `cb.channelMessages` | `{channelId, cursor?}` | `{items, next_cursor, directory}` | no |
| `cb.createChannel` | `{name, kind: "channel"\|"group", description?, projectId?, memberUserIds?, memberAgentIds?}` | `ChannelOut` | yes, `assertWritable("create channels")` |
| `cb.openDm` | `{userId?, agentId?}` (exactly one) | `ChannelOut` | yes, `assertWritable("start direct messages")` |
| `cb.sendChannelMessage` | `{channelId, text (1-4000), inReplyToId?, idempotencyKey}` | `ChannelMessageOut` | yes, `assertWritable("send messages")` |
| `cb.markChannelRead` | `{channelId}` | `{channel_id, last_read_at, unread_count}` | no (own cursor only; allowed for viewers and manager preview) |

`cb.session` also returns `me: { id, displayName } | null` so the panel knows which messages and mentions are the signed-in user's.

Worker settings: `notifyOnMessages` (boolean, default true). The worker notifies on `channel.message_posted` events by refetching `GET /channels`, diffing against the previous snapshot, and notifying only when a DM's `unread_count` or any channel's `unread_mentions` increased. It never notifies for the channel the panel is currently viewing (the panel reports it with `cb.markChannelRead`, which also refreshes the worker's snapshot), when `notifyOnMessages` is off, or more than once per 10 s. Message alerts go to every role, viewers included, because reading is allowed; review alerts stay member-and-up.

## Panel

Tabs: `Pulse`, `Tasks`, `Chat` (total unread badge), `More`. Projects moves into More. Chat routes: directory, thread, new (channel/group), new DM.
