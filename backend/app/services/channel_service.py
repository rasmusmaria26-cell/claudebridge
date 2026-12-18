"""Team chat: public channels, private groups and direct messages between teammates and agents.

Used by both the REST routes and the MCP tools, so visibility, write rules, @mention parsing and
unread counting cannot drift between interfaces.

Rules (see docs/superpowers/specs/2026-12-15-orca-messaging-contract.md):
* A public channel is visible to every workspace member; groups and DMs only to their participants.
  Everyone else gets 404, so a private conversation's existence is not leaked.
* Agents see a channel that has a project only when they belong to that project.
* Creating, posting and opening a DM are writes (member or higher for teammates). Marking a channel
  read only moves the caller's own cursor, so a viewer may do it.
* Channel and DM messages never set `receiver_agent_id`, so they stay out of the agent inbox.
* Events carry ids only; message text never goes into audit metadata or `pg_notify`.
"""

import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import and_, func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core import event_dispatcher
from app.models import (
    Agent,
    Channel,
    ChannelMember,
    Message,
    MessageReaction,
    User,
    Workspace,
    WorkspaceMember,
)
from app.models.enums import ActorType, AgentStatus, WorkspaceRole
from app.schemas.channels import (
    ChannelMessageOut,
    ChannelOut,
    Directory,
    DirectoryAgent,
    DirectoryUser,
    LastMessage,
    Mention,
    Participant,
    Pinned,
    Reaction,
    Reader,
    ReplyPreview,
    Snippet,
)
from app.services import access, agent_service, audit_service, presence, throttle
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from app.utils.pagination import decode_cursor, encode_cursor

MAX_PAGE = 100
MAX_GROUP_MEMBERS = 50
MAX_MENTIONS = 20
PREVIEW_CHARS = 120
REPLY_PREVIEW_CHARS = 80
GENERAL = "general"
ALL_HANDLES = {"channel", "everyone"}

_MENTION_RE = re.compile(r"(?<![\w@])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})")
_HANDLE_JUNK = re.compile(r"[^a-z0-9._-]+")


def _now() -> datetime:
    return datetime.now(UTC)


def handle_of(name: str, fallback: str = "") -> str:
    """The `@handle` for a teammate's display name or an agent's name."""
    h = _HANDLE_JUNK.sub("-", name.strip().lower()).strip("-")
    return h or _HANDLE_JUNK.sub("-", fallback.lower()).strip("-")


def _user_handle(user: User) -> str:
    return handle_of(user.display_name, user.email.split("@")[0])


def _agent_tool(agent: Agent) -> str | None:
    health = agent.runner_health or {}
    if health.get("mode") == "interactive_hook":
        return "claude"
    executor = health.get("executor")
    return executor if executor in ("claude", "codex", "agy") else None


# ---------------------------------------------------------------- workspace setup


def ensure_general(db: Session, workspace: Workspace) -> Channel:
    """Creates #general for a new workspace (no event: nobody is listening yet)."""
    channel = Channel(
        workspace_id=workspace.id,
        name=GENERAL,
        kind="channel",
        description="Workspace-wide chat for everyone and every agent",
        created_by_user_id=workspace.owner_id,
    )
    db.add(channel)
    db.flush()
    return channel


# ---------------------------------------------------------------- identity and access


def _me(actor: Actor) -> tuple[uuid.UUID | None, uuid.UUID | None]:
    """(user_id, agent_id): exactly one is set."""
    return (actor.user.id if actor.user else None, actor.agent.id if actor.agent else None)


def _workspace_id(actor: Actor) -> uuid.UUID | None:
    return actor.agent.workspace_id if actor.agent else None


def _is_participant(db: Session, actor: Actor, channel_id: uuid.UUID) -> bool:
    user_id, agent_id = _me(actor)
    q = select(ChannelMember.id).where(ChannelMember.channel_id == channel_id)
    q = q.where(ChannelMember.user_id == user_id if user_id else ChannelMember.agent_id == agent_id)
    return db.scalar(q) is not None


def _load_visible(
    db: Session, actor: Actor, channel_id: uuid.UUID
) -> tuple[Channel, WorkspaceRole | None]:
    """The channel if the caller may see it, otherwise 404 (never 403: existence stays hidden)."""
    channel = db.get(Channel, channel_id)
    if channel is None:
        raise NotFoundError("Channel not found")
    role = None
    if actor.agent is not None:
        if actor.agent.workspace_id != channel.workspace_id:
            raise NotFoundError("Channel not found")
        if channel.project_id and not access.agent_in_project(
            db, actor.agent.id, channel.project_id
        ):
            raise NotFoundError("Channel not found")
    else:
        role = access.user_role(db, actor.user, channel.workspace_id)
        if role is None:
            raise NotFoundError("Channel not found")
    if channel.kind != "channel" and not _is_participant(db, actor, channel.id):
        raise NotFoundError("Channel not found")
    return channel, role


def _require_writer(role: WorkspaceRole | None) -> None:
    if role is not None and role == WorkspaceRole.VIEWER:
        raise PermissionDenied("Requires workspace role 'member' or higher")


def _principal_since(db: Session, actor: Actor, workspace_id: uuid.UUID) -> datetime:
    """When the caller joined: the baseline for unread counts in channels they never opened."""
    if actor.agent is not None:
        return actor.agent.created_at
    joined = db.scalar(
        select(WorkspaceMember.created_at).where(
            WorkspaceMember.workspace_id == workspace_id, WorkspaceMember.user_id == actor.user.id
        )
    )
    return joined or _now()


# ---------------------------------------------------------------- name lookups


def _actors(
    db: Session, user_ids: set[uuid.UUID], agent_ids: set[uuid.UUID]
) -> tuple[dict[uuid.UUID, str], dict[uuid.UUID, str | None], dict[uuid.UUID, str]]:
    users: dict[uuid.UUID, str] = {}
    user_avatars: dict[uuid.UUID, str | None] = {}
    agents: dict[uuid.UUID, str] = {}
    if user_ids:
        for i, n, av in db.execute(
            select(User.id, User.display_name, User.avatar).where(User.id.in_(user_ids))
        ).all():
            users[i] = n
            user_avatars[i] = av
    if agent_ids:
        agents = {
            i: n
            for i, n in db.execute(
                select(Agent.id, Agent.name).where(Agent.id.in_(agent_ids))
            ).all()
        }
    return users, user_avatars, agents


def _names(
    db: Session, user_ids: set[uuid.UUID], agent_ids: set[uuid.UUID]
) -> tuple[dict[uuid.UUID, str], dict[uuid.UUID, str]]:
    users, _, agents = _actors(db, user_ids, agent_ids)
    return users, agents


def _sender(
    m: Message,
    users: dict,
    agents: dict,
    user_avatars: dict[uuid.UUID, str | None] | None = None,
) -> Participant:
    if m.sender_user_id is not None:
        return Participant(
            kind="user",
            id=m.sender_user_id,
            name=users.get(m.sender_user_id, "?"),
            avatar=user_avatars.get(m.sender_user_id) if user_avatars else None,
        )
    return Participant(kind="agent", id=m.sender_agent_id, name=agents.get(m.sender_agent_id, "?"))


def _text(m: Message) -> str:
    t = (m.content or {}).get("text")
    return t if isinstance(t, str) else ""


def _snippet(m: Message) -> Snippet | None:
    raw = (m.content or {}).get("snippet")
    if not isinstance(raw, dict):
        return None
    try:
        return Snippet(**raw)
    except ValueError:
        return None


def _summary(m: Message) -> str:
    """One-line text for previews: the message text, or the attached file for a code-only message."""
    text = _text(m)
    if text.strip():
        return text
    snip = _snippet(m)
    return f"[code] {snip.file_path}" if snip else ""


def _preview(text: str, limit: int) -> str:
    one = " ".join(text.split())
    return one if len(one) <= limit else one[: limit - 1] + "…"


# ---------------------------------------------------------------- mentions


def resolve_mentions(db: Session, channel: Channel, text: str) -> list[dict]:
    """`@handle` tokens that name a teammate or agent who can see this channel, or @channel/@everyone."""
    tokens: list[str] = []
    for raw in _MENTION_RE.findall(text):
        token = raw.rstrip("._-").lower()
        if token and token not in tokens:
            tokens.append(token)
        if len(tokens) >= MAX_MENTIONS:
            break
    if not tokens:
        return []
    private = channel.kind != "channel"
    allowed_users: set[uuid.UUID] | None = None
    allowed_agents: set[uuid.UUID] | None = None
    if private:
        rows = db.execute(
            select(ChannelMember.user_id, ChannelMember.agent_id).where(
                ChannelMember.channel_id == channel.id
            )
        ).all()
        allowed_users = {u for u, _ in rows if u}
        allowed_agents = {a for _, a in rows if a}
    users = db.scalars(
        select(User)
        .join(WorkspaceMember, WorkspaceMember.user_id == User.id)
        .where(WorkspaceMember.workspace_id == channel.workspace_id)
        .order_by(User.created_at, User.id)
    ).all()
    agents = db.scalars(
        select(Agent).where(Agent.workspace_id == channel.workspace_id).order_by(Agent.name)
    ).all()
    by_handle: dict[str, tuple[str, uuid.UUID, str]] = {}
    for u in users:
        if allowed_users is not None and u.id not in allowed_users:
            continue
        by_handle.setdefault(_user_handle(u), ("user", u.id, u.display_name))
    for a in agents:
        if allowed_agents is not None and a.id not in allowed_agents:
            continue
        by_handle.setdefault(handle_of(a.name), ("agent", a.id, a.name))
    out: list[dict] = []
    for token in tokens:
        if token in ALL_HANDLES and token not in by_handle:
            out.append({"kind": "all", "id": None, "name": token})
        elif token in by_handle:
            kind, ident, name = by_handle[token]
            out.append({"kind": kind, "id": str(ident), "name": name})
    return out


def _mentions_me(actor: Actor):
    """SQL condition: the message names the caller or everybody."""
    user_id, agent_id = _me(actor)
    kind, ident = ("user", user_id) if user_id else ("agent", agent_id)
    return or_(
        Message.mentions.contains([{"kind": kind, "id": str(ident)}]),
        Message.mentions.contains([{"kind": "all"}]),
    )


# ---------------------------------------------------------------- listing


def _visible_query(actor: Actor, workspace_id: uuid.UUID):
    user_id, agent_id = _me(actor)
    member = ChannelMember.user_id == user_id if user_id else ChannelMember.agent_id == agent_id
    mine = select(ChannelMember.channel_id).where(member)
    cond = or_(Channel.kind == "channel", Channel.id.in_(mine))
    q = select(Channel).where(Channel.workspace_id == workspace_id, cond)
    if actor.agent is not None:
        from app.models import ProjectAgent

        projects = select(ProjectAgent.project_id).where(ProjectAgent.agent_id == agent_id)
        q = q.where(or_(Channel.project_id.is_(None), Channel.project_id.in_(projects)))
    return q


def visible_channel_ids(actor: Actor, workspace_id: uuid.UUID):
    """SELECT of the channel ids the caller may see (used to hide private chat from /activity)."""
    return _visible_query(actor, workspace_id).with_only_columns(Channel.id)


def _unread_since(channel: Channel, cursor: ChannelMember | None, joined: datetime) -> datetime:
    if cursor is not None and cursor.last_read_at is not None:
        return cursor.last_read_at
    if cursor is not None:
        return max(cursor.created_at, channel.created_at)
    return max(joined, channel.created_at)


def _not_mine(actor: Actor):
    user_id, agent_id = _me(actor)
    if user_id:
        return Message.sender_user_id.is_distinct_from(user_id)
    return Message.sender_agent_id.is_distinct_from(agent_id)


def _unread_counts(
    db: Session, actor: Actor, channels: list[Channel], cursors: dict, joined: datetime
) -> dict[uuid.UUID, tuple[int, int]]:
    out: dict[uuid.UUID, tuple[int, int]] = {}
    for ch in channels:
        since = _unread_since(ch, cursors.get(ch.id), joined)
        base = and_(Message.channel_id == ch.id, Message.created_at > since, _not_mine(actor))
        unread = db.scalar(select(func.count()).select_from(Message).where(base)) or 0
        if unread == 0:
            out[ch.id] = (0, 0)
        elif ch.kind == "dm":
            out[ch.id] = (unread, unread)  # every unread DM is addressed to the caller
        else:
            mentions = (
                db.scalar(
                    select(func.count()).select_from(Message).where(base, _mentions_me(actor))
                )
                or 0
            )
            out[ch.id] = (unread, mentions)
    return out


def _last_messages(db: Session, channel_ids: list[uuid.UUID]) -> dict[uuid.UUID, Message]:
    if not channel_ids:
        return {}
    rows = db.scalars(
        select(Message)
        .where(Message.channel_id.in_(channel_ids))
        .distinct(Message.channel_id)
        .order_by(Message.channel_id, Message.created_at.desc(), Message.id.desc())
    ).all()
    return {m.channel_id: m for m in rows}


def list_channels(db: Session, actor: Actor, workspace_id: uuid.UUID) -> list[ChannelOut]:
    channels = list(db.scalars(_visible_query(actor, workspace_id)))
    if not channels:
        return []
    ids = [c.id for c in channels]
    user_id, agent_id = _me(actor)
    mine = db.scalars(
        select(ChannelMember).where(
            ChannelMember.channel_id.in_(ids),
            ChannelMember.user_id == user_id if user_id else ChannelMember.agent_id == agent_id,
        )
    ).all()
    cursors = {m.channel_id: m for m in mine}
    joined = _principal_since(db, actor, workspace_id)
    counts = _unread_counts(db, actor, channels, cursors, joined)
    last = _last_messages(db, ids)

    private_ids = [c.id for c in channels if c.kind != "channel"]
    members: dict[uuid.UUID, list[ChannelMember]] = {i: [] for i in private_ids}
    if private_ids:
        for m in db.scalars(
            select(ChannelMember)
            .where(ChannelMember.channel_id.in_(private_ids))
            .order_by(ChannelMember.created_at, ChannelMember.id)
        ):
            members[m.channel_id].append(m)

    user_ids = {m.user_id for ms in members.values() for m in ms if m.user_id}
    agent_ids = {m.agent_id for ms in members.values() for m in ms if m.agent_id}
    for m in last.values():
        if m.sender_user_id:
            user_ids.add(m.sender_user_id)
        if m.sender_agent_id:
            agent_ids.add(m.sender_agent_id)
    users, user_avatars, agents = _actors(db, user_ids, agent_ids)

    def participant(m: ChannelMember) -> Participant:
        if m.user_id:
            return Participant(
                kind="user",
                id=m.user_id,
                name=users.get(m.user_id, "?"),
                avatar=user_avatars.get(m.user_id),
            )
        return Participant(kind="agent", id=m.agent_id, name=agents.get(m.agent_id, "?"))

    me_key = ("user", user_id) if user_id else ("agent", agent_id)
    result: list[ChannelOut] = []
    for ch in channels:
        ms = members.get(ch.id, [])
        parts = [participant(m) for m in ms[:MAX_GROUP_MEMBERS]]
        peer = None
        if ch.kind == "dm":
            peer = next((p for p in parts if (p.kind, p.id) != me_key), None)
        lm = last.get(ch.id)
        unread, unread_mentions = counts[ch.id]
        result.append(
            ChannelOut(
                id=ch.id,
                workspace_id=ch.workspace_id,
                project_id=ch.project_id,
                name=ch.name,
                kind=ch.kind,
                description=ch.description,
                created_at=ch.created_at,
                member_count=len(ms) if ch.kind != "channel" else _workspace_population(db, ch),
                members=parts if ch.kind != "channel" else [],
                dm_peer=peer,
                unread_count=unread,
                unread_mentions=unread_mentions,
                last_message=(
                    LastMessage(
                        id=lm.id,
                        created_at=lm.created_at,
                        sender=_sender(lm, users, agents, user_avatars),
                        preview=_preview(_summary(lm), PREVIEW_CHARS),
                    )
                    if lm
                    else None
                ),
                last_activity_at=lm.created_at if lm else ch.created_at,
            )
        )
    result.sort(key=lambda c: (c.last_activity_at, c.created_at), reverse=True)
    return result


def _workspace_population(db: Session, channel: Channel) -> int:
    users = db.scalar(
        select(func.count())
        .select_from(WorkspaceMember)
        .where(WorkspaceMember.workspace_id == channel.workspace_id)
    )
    agents = db.scalar(
        select(func.count()).select_from(Agent).where(Agent.workspace_id == channel.workspace_id)
    )
    return (users or 0) + (agents or 0)


def get_channel(db: Session, actor: Actor, channel_id: uuid.UUID) -> ChannelOut:
    channel, _ = _load_visible(db, actor, channel_id)
    return next(c for c in list_channels(db, actor, channel.workspace_id) if c.id == channel.id)


# ---------------------------------------------------------------- directory


def directory(db: Session, actor: Actor, workspace_id: uuid.UUID) -> Directory:
    rows = db.execute(
        select(User, WorkspaceMember.role)
        .join(WorkspaceMember, WorkspaceMember.user_id == User.id)
        .where(WorkspaceMember.workspace_id == workspace_id)
        .order_by(User.display_name, User.id)
    ).all()
    agents = db.scalars(
        select(Agent).where(Agent.workspace_id == workspace_id).order_by(Agent.name)
    ).all()
    return Directory(
        users=[
            DirectoryUser(
                id=u.id,
                display_name=u.display_name,
                handle=_user_handle(u),
                role=r.value,
                avatar=u.avatar,
                last_seen_at=u.last_seen_at,
                online=presence.is_online(u.last_seen_at),
            )
            for u, r in rows
        ],
        agents=[
            DirectoryAgent(
                id=a.id,
                name=a.name,
                handle=handle_of(a.name),
                tool=_agent_tool(a),
                status=agent_service.effective_status(a).value,
                last_seen_at=a.last_seen_at,
                online=agent_service.effective_status(a) != AgentStatus.OFFLINE,
            )
            for a in agents
        ],
    )


# ---------------------------------------------------------------- creating channels and DMs


def _add_member(db: Session, channel_id: uuid.UUID, *, user_id=None, agent_id=None) -> None:
    db.add(ChannelMember(channel_id=channel_id, user_id=user_id, agent_id=agent_id))


def create_channel(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    name: str,
    kind: str,
    description: str | None,
    project_id: uuid.UUID | None,
    member_user_ids: list[uuid.UUID],
    member_agent_ids: list[uuid.UUID],
) -> ChannelOut:
    if actor.user is None:
        raise PermissionDenied("Only teammates can create channels")
    access.require_workspace_role(db, actor.user, workspace_id, WorkspaceRole.MEMBER)
    if kind not in ("channel", "group"):
        raise AppError("kind must be 'channel' or 'group'", code="invalid_kind")
    if project_id is not None:
        access.get_project_in_workspace(db, project_id, workspace_id)
    user_ids = list(dict.fromkeys([*member_user_ids, actor.user.id]))
    agent_ids = list(dict.fromkeys(member_agent_ids))
    if len(user_ids) + len(agent_ids) > MAX_GROUP_MEMBERS:
        raise AppError(f"At most {MAX_GROUP_MEMBERS} members", code="too_many_members")
    if user_ids:
        found = set(
            db.scalars(
                select(WorkspaceMember.user_id).where(
                    WorkspaceMember.workspace_id == workspace_id,
                    WorkspaceMember.user_id.in_(user_ids),
                )
            )
        )
        if found != set(user_ids):
            raise NotFoundError("User not found")
    if agent_ids:
        found = set(
            db.scalars(
                select(Agent.id).where(Agent.workspace_id == workspace_id, Agent.id.in_(agent_ids))
            )
        )
        if found != set(agent_ids):
            raise NotFoundError("Agent not found")
        if project_id is not None:
            for aid in agent_ids:
                if not access.agent_in_project(db, aid, project_id):
                    raise AppError("Agent is not on this project", code="agent_not_in_project")
    channel = Channel(
        workspace_id=workspace_id,
        project_id=project_id,
        name=name,
        kind=kind,
        description=description,
        created_by_user_id=actor.user.id,
    )
    db.add(channel)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError(
            "A channel with this name already exists", code="channel_exists"
        ) from None
    for uid in user_ids:
        _add_member(db, channel.id, user_id=uid)
    for aid in agent_ids:
        _add_member(db, channel.id, agent_id=aid)
    audit_service.record(
        db,
        action="channel.created",
        actor_type=ActorType.USER,
        actor_id=actor.user.id,
        workspace_id=workspace_id,
        resource_type="channel",
        resource_id=channel.id,
        meta={"kind": kind, "members": len(user_ids) + len(agent_ids)},
        live_resource_id=kind == "channel",
    )
    db.commit()
    return get_channel(db, actor, channel.id)


def _dm_key(a: tuple[str, uuid.UUID], b: tuple[str, uuid.UUID]) -> str:
    first, second = sorted([f"{a[0]}:{a[1]}", f"{b[0]}:{b[1]}"])
    return f"{first}|{second}"


def open_dm(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID | None,
    agent_id: uuid.UUID | None,
) -> tuple[ChannelOut, bool]:
    if (user_id is None) == (agent_id is None):
        raise AppError("Give exactly one of user_id or agent_id", code="invalid_recipient")
    if actor.user is not None:
        access.require_workspace_role(db, actor.user, workspace_id, WorkspaceRole.MEMBER)
    me = ("u", actor.user.id) if actor.user else ("a", actor.agent.id)
    if user_id is not None:
        peer = ("u", user_id)
        if (
            db.scalar(
                select(WorkspaceMember.id).where(
                    WorkspaceMember.workspace_id == workspace_id,
                    WorkspaceMember.user_id == user_id,
                )
            )
            is None
        ):
            raise NotFoundError("User not found")
    else:
        peer = ("a", agent_id)
        access.get_agent_in_workspace(db, agent_id, workspace_id)
    if peer == me:
        raise AppError("Cannot start a conversation with yourself", code="invalid_recipient")
    key = _dm_key(me, peer)

    def existing() -> Channel | None:
        return db.scalar(
            select(Channel).where(
                Channel.workspace_id == workspace_id, Channel.kind == "dm", Channel.dm_key == key
            )
        )

    channel = existing()
    created = False
    if channel is None:
        channel = Channel(
            workspace_id=workspace_id,
            kind="dm",
            dm_key=key,
            created_by_user_id=actor.user.id if actor.user else None,
            created_by_agent_id=actor.agent.id if actor.agent else None,
        )
        db.add(channel)
        try:
            db.flush()
            created = True
        except IntegrityError:  # lost a race with the same pair: use theirs
            db.rollback()
            channel = existing()
            if channel is None:
                raise
    if created:
        for who in (me, peer):
            if who[0] == "u":
                _add_member(db, channel.id, user_id=who[1])
            else:
                _add_member(db, channel.id, agent_id=who[1])
        audit_service.record(
            db,
            action="channel.created",
            actor_type=actor.actor_type,
            actor_id=actor.actor_id,
            workspace_id=workspace_id,
            resource_type="channel",
            resource_id=channel.id,
            meta={"kind": "dm"},
            live_resource_id=False,
        )
    db.commit()
    return get_channel(db, actor, channel.id), created


# ---------------------------------------------------------------- messages


@dataclass
class PostResult:
    message: ChannelMessageOut
    deduplicated: bool = False


def _message_outs(
    db: Session, rows: list[Message], actor: Actor | None = None
) -> list[ChannelMessageOut]:
    user_ids = {m.sender_user_id for m in rows if m.sender_user_id}
    agent_ids = {m.sender_agent_id for m in rows if m.sender_agent_id}
    reply_ids = {m.in_reply_to_id for m in rows if m.in_reply_to_id}
    replies = {}
    if reply_ids:
        replies = {m.id: m for m in db.scalars(select(Message).where(Message.id.in_(reply_ids)))}
        user_ids |= {m.sender_user_id for m in replies.values() if m.sender_user_id}
        agent_ids |= {m.sender_agent_id for m in replies.values() if m.sender_agent_id}
    reactions_by_message = _reactions_for(db, [m.id for m in rows], actor)
    user_ids |= {m.pinned_by_user_id for m in rows if m.pinned_by_user_id}
    agent_ids |= {m.pinned_by_agent_id for m in rows if m.pinned_by_agent_id}
    users, user_avatars, agents = _actors(db, user_ids, agent_ids)
    out = []
    for m in rows:
        reply = replies.get(m.in_reply_to_id) if m.in_reply_to_id else None
        out.append(
            ChannelMessageOut(
                id=m.id,
                channel_id=m.channel_id,
                sender=_sender(m, users, agents, user_avatars),
                text=_text(m),
                mentions=[Mention(**x) for x in (m.mentions or [])],
                in_reply_to_id=m.in_reply_to_id,
                reply_to=(
                    ReplyPreview(
                        id=reply.id,
                        sender_name=_sender(reply, users, agents, user_avatars).name,
                        preview=_preview(_summary(reply), REPLY_PREVIEW_CHARS),
                    )
                    if reply
                    else None
                ),
                snippet=_snippet(m),
                reactions=[] if m.deleted_at else reactions_by_message.get(m.id, []),
                edited_at=m.edited_at,
                deleted=m.deleted_at is not None,
                pinned=(
                    Pinned(
                        at=m.pinned_at,
                        by=users.get(m.pinned_by_user_id)
                        or agents.get(m.pinned_by_agent_id)
                        or "Teammate",
                    )
                    if m.pinned_at and m.deleted_at is None
                    else None
                ),
                created_at=m.created_at,
            )
        )
    return out


MAX_REACTION_KINDS = 20
MAX_REACTION_NAMES = 10


def _reactions_for(
    db: Session, message_ids: list[uuid.UUID], actor: Actor | None
) -> dict[uuid.UUID, list[Reaction]]:
    """Reactions grouped per message and emoji, in order of first use (one query for the whole page)."""
    if not message_ids:
        return {}
    rows = list(
        db.scalars(
            select(MessageReaction)
            .where(MessageReaction.message_id.in_(message_ids))
            .order_by(MessageReaction.created_at, MessageReaction.id)
        )
    )
    if not rows:
        return {}
    users, agents = _names(
        db, {r.user_id for r in rows if r.user_id}, {r.agent_id for r in rows if r.agent_id}
    )
    me_user, me_agent = _me(actor) if actor is not None else (None, None)
    grouped: dict[uuid.UUID, dict[str, Reaction]] = {}
    for r in rows:
        bucket = grouped.setdefault(r.message_id, {})
        item = bucket.setdefault(r.emoji, Reaction(emoji=r.emoji, count=0))
        item.count += 1
        if (me_user and r.user_id == me_user) or (me_agent and r.agent_id == me_agent):
            item.reacted_by_me = True
        if len(item.by) < MAX_REACTION_NAMES:
            item.by.append(
                users.get(r.user_id, "Teammate") if r.user_id else agents.get(r.agent_id, "agent")
            )
    return {mid: list(b.values()) for mid, b in grouped.items()}


def react(
    db: Session,
    actor: Actor,
    channel_id: uuid.UUID,
    message_id: uuid.UUID,
    emoji: str,
    on: bool,
) -> list[Reaction]:
    """Adds or removes the caller's reaction (idempotent). Writers only, like posting."""
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    msg = db.get(Message, message_id)
    if msg is None or msg.channel_id != channel.id:
        raise NotFoundError("Message not found")
    user_id, agent_id = _me(actor)
    mine = and_(
        MessageReaction.message_id == msg.id,
        MessageReaction.emoji == emoji,
        MessageReaction.user_id == user_id if user_id else MessageReaction.agent_id == agent_id,
    )
    existing = db.scalar(select(MessageReaction).where(mine))
    changed = False
    if on and existing is None:
        kinds = db.scalar(
            select(func.count(func.distinct(MessageReaction.emoji))).where(
                MessageReaction.message_id == msg.id
            )
        )
        if (kinds or 0) >= MAX_REACTION_KINDS and not db.scalar(
            select(MessageReaction.id).where(
                MessageReaction.message_id == msg.id, MessageReaction.emoji == emoji
            )
        ):
            raise AppError("Too many different reactions on this message", code="too_many")
        db.add(MessageReaction(message_id=msg.id, user_id=user_id, agent_id=agent_id, emoji=emoji))
        try:
            db.flush()
            changed = True
        except IntegrityError:  # a concurrent identical request won the race: same end state
            db.rollback()
    elif not on and existing is not None:
        db.delete(existing)
        changed = True
    if changed:
        audience = None
        if channel.kind != "channel":
            audience = list(
                db.scalars(
                    select(ChannelMember.user_id).where(
                        ChannelMember.channel_id == channel.id, ChannelMember.user_id.is_not(None)
                    )
                )
            )
        # Ids only (no emoji text), no audit row: reactions are light and frequent.
        event_dispatcher.notify(
            db,
            channel.workspace_id,
            "channel.reaction",
            "channel",
            channel.id,
            {"message_id": str(msg.id)},
            audience=audience,
        )
    db.commit()
    return _reactions_for(db, [msg.id], actor).get(msg.id, [])


MAX_PINS = 20


def _audience(db: Session, channel: Channel) -> list[uuid.UUID] | None:
    """Private conversations deliver live events to their participants only."""
    if channel.kind == "channel":
        return None
    return list(
        db.scalars(
            select(ChannelMember.user_id).where(
                ChannelMember.channel_id == channel.id, ChannelMember.user_id.is_not(None)
            )
        )
    )


def _load_message(db: Session, channel: Channel, message_id: uuid.UUID) -> Message:
    msg = db.get(Message, message_id)
    if msg is None or msg.channel_id != channel.id:
        raise NotFoundError("Message not found")
    return msg


def _is_author(actor: Actor, msg: Message) -> bool:
    user_id, agent_id = _me(actor)
    return (user_id is not None and msg.sender_user_id == user_id) or (
        agent_id is not None and msg.sender_agent_id == agent_id
    )


def _changed(db: Session, actor: Actor, channel: Channel, msg: Message, action: str) -> None:
    """Ids-only audit row and live event; never the message text."""
    audit_service.record(
        db,
        action=f"channel.{action}",
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=channel.workspace_id,
        resource_type="channel",
        resource_id=channel.id,
        meta={"message_id": str(msg.id), "kind": channel.kind},
        live_resource_id=False,
    )
    event_dispatcher.notify(
        db,
        channel.workspace_id,
        f"channel.{action}",
        "channel",
        channel.id,
        {"message_id": str(msg.id)},
        audience=_audience(db, channel),
    )


def edit_message(
    db: Session, actor: Actor, channel_id: uuid.UUID, message_id: uuid.UUID, text: str
) -> ChannelMessageOut:
    """Only the author edits their own message; no new inbox delivery or alert is created."""
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    msg = _load_message(db, channel, message_id)
    if msg.deleted_at is not None:
        raise NotFoundError("Message not found")
    if not _is_author(actor, msg):
        raise PermissionDenied("You can only edit your own messages")
    has_snippet = _snippet(msg) is not None
    if not text.strip() and not has_snippet:
        raise AppError("Message cannot be empty", code="empty_message")
    content = dict(msg.content or {})
    content["text"] = text
    msg.content = content
    msg.mentions = resolve_mentions(db, channel, text)
    msg.edited_at = _now()
    _changed(db, actor, channel, msg, "message_edited")
    db.commit()
    db.refresh(msg)
    return _message_outs(db, [msg], actor)[0]


def delete_message(db: Session, actor: Actor, channel_id: uuid.UUID, message_id: uuid.UUID) -> None:
    """Soft delete by the author: content is wiped, the tombstone keeps ordering and replies."""
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    msg = _load_message(db, channel, message_id)
    if not _is_author(actor, msg):
        raise PermissionDenied("You can only delete your own messages")
    if msg.deleted_at is not None:
        return
    msg.content = {"text": ""}
    msg.mentions = []
    msg.deleted_at = _now()
    msg.pinned_at = None
    msg.pinned_by_user_id = None
    msg.pinned_by_agent_id = None
    db.execute(MessageReaction.__table__.delete().where(MessageReaction.message_id == msg.id))
    _changed(db, actor, channel, msg, "message_deleted")
    db.commit()


def pin_message(
    db: Session,
    actor: Actor,
    channel_id: uuid.UUID,
    message_id: uuid.UUID,
    on: bool,
) -> ChannelMessageOut:
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    msg = _load_message(db, channel, message_id)
    if msg.deleted_at is not None:
        raise NotFoundError("Message not found")
    if on and msg.pinned_at is None:
        pins = db.scalar(
            select(func.count())
            .select_from(Message)
            .where(Message.channel_id == channel.id, Message.pinned_at.is_not(None))
        )
        if (pins or 0) >= MAX_PINS:
            raise AppError("Too many pinned messages", code="too_many")
        user_id, agent_id = _me(actor)
        msg.pinned_at = _now()
        msg.pinned_by_user_id = user_id
        msg.pinned_by_agent_id = agent_id
        _changed(db, actor, channel, msg, "pinned")
    elif not on and msg.pinned_at is not None:
        msg.pinned_at = None
        msg.pinned_by_user_id = None
        msg.pinned_by_agent_id = None
        _changed(db, actor, channel, msg, "pinned")
    db.commit()
    db.refresh(msg)
    return _message_outs(db, [msg], actor)[0]


def pinned_messages(db: Session, actor: Actor, channel_id: uuid.UUID) -> list[ChannelMessageOut]:
    channel, _role = _load_visible(db, actor, channel_id)
    rows = list(
        db.scalars(
            select(Message)
            .where(
                Message.channel_id == channel.id,
                Message.pinned_at.is_not(None),
                Message.deleted_at.is_(None),
            )
            .order_by(Message.pinned_at.desc(), Message.id)
        )
    )
    return _message_outs(db, rows, actor)


def _upsert_cursor(db: Session, actor: Actor, channel_id: uuid.UUID, when: datetime) -> None:
    user_id, agent_id = _me(actor)
    if user_id:
        stmt = pg_insert(ChannelMember).values(
            channel_id=channel_id, user_id=user_id, last_read_at=when
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[ChannelMember.channel_id, ChannelMember.user_id],
            index_where=ChannelMember.user_id.is_not(None),
            set_={
                "last_read_at": func.greatest(
                    ChannelMember.last_read_at, stmt.excluded.last_read_at
                )
            },
        )
    else:
        stmt = pg_insert(ChannelMember).values(
            channel_id=channel_id, agent_id=agent_id, last_read_at=when
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[ChannelMember.channel_id, ChannelMember.agent_id],
            index_where=ChannelMember.agent_id.is_not(None),
            set_={
                "last_read_at": func.greatest(
                    ChannelMember.last_read_at, stmt.excluded.last_read_at
                )
            },
        )
    db.execute(stmt)


def _find_by_key(db: Session, actor: Actor, key: str) -> Message | None:
    user_id, agent_id = _me(actor)
    col = Message.sender_user_id == user_id if user_id else Message.sender_agent_id == agent_id
    return db.scalar(select(Message).where(col, Message.idempotency_key == key))


def post_message(
    db: Session,
    actor: Actor,
    channel_id: uuid.UUID,
    *,
    text: str,
    in_reply_to_id: uuid.UUID | None = None,
    idempotency_key: str | None = None,
    snippet: Snippet | None = None,
) -> PostResult:
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    if not text.strip() and snippet is None:
        raise AppError("Message cannot be empty", code="empty_message")
    if idempotency_key:
        prior = _find_by_key(db, actor, idempotency_key)
        if prior is not None:
            if prior.channel_id != channel.id:
                raise ConflictError("idempotency_key was used in another channel", code="conflict")
            return PostResult(_message_outs(db, [prior], actor)[0], deduplicated=True)
    if in_reply_to_id is not None:
        parent = db.get(Message, in_reply_to_id)
        if parent is None or parent.channel_id != channel.id:
            raise NotFoundError("Message not found")
    user_id, agent_id = _me(actor)
    throttle.check_chat_send("user" if user_id else "agent", user_id or agent_id, channel.id)
    receiver_user_id = None
    if channel.kind == "dm":
        q = select(ChannelMember.user_id).where(
            ChannelMember.channel_id == channel.id, ChannelMember.user_id.is_not(None)
        )
        if user_id is not None:
            q = q.where(ChannelMember.user_id != user_id)
        receiver_user_id = db.scalar(q)
    msg = Message(
        workspace_id=channel.workspace_id,
        project_id=channel.project_id,
        channel_id=channel.id,
        sender_user_id=user_id,
        sender_agent_id=agent_id,
        receiver_user_id=receiver_user_id,
        in_reply_to_id=in_reply_to_id,
        content={"text": text, **({"snippet": snippet.model_dump()} if snippet else {})},
        mentions=resolve_mentions(db, channel, text),
        idempotency_key=idempotency_key,
    )
    db.add(msg)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        prior = _find_by_key(db, actor, idempotency_key) if idempotency_key else None
        if prior is not None and prior.channel_id == channel.id:
            return PostResult(_message_outs(db, [prior], actor)[0], deduplicated=True)
        raise
    _upsert_cursor(db, actor, channel.id, msg.created_at or _now())
    # Ids only: the text is never copied into audit metadata or the event stream.
    audit_service.record(
        db,
        action="channel.message_posted",
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=channel.workspace_id,
        resource_type="channel",
        resource_id=channel.id,
        meta={"message_id": str(msg.id), "kind": channel.kind, "mentions": len(msg.mentions)},
        live_resource_id=channel.kind == "channel",
    )
    db.commit()
    db.refresh(msg)
    return PostResult(_message_outs(db, [msg], actor)[0])


def channel_messages(
    db: Session,
    actor: Actor,
    channel_id: uuid.UUID,
    *,
    limit: int = 50,
    cursor: str | None = None,
) -> tuple[list[ChannelMessageOut], str | None]:
    items, next_cursor, _ = channel_messages_with_readers(
        db, actor, channel_id, limit=limit, cursor=cursor, with_readers=False
    )
    return items, next_cursor


def readers_of(db: Session, actor: Actor, channel: Channel) -> list[Reader]:
    """Other participants' read cursors. Only reachable after `_load_visible`, so only participants
    of a private conversation (or workspace members for a public channel) ever see them."""
    user_id, agent_id = _me(actor)
    q = select(ChannelMember).where(
        ChannelMember.channel_id == channel.id, ChannelMember.last_read_at.is_not(None)
    )
    rows = [
        r
        for r in db.scalars(q)
        if (r.user_id is None or r.user_id != user_id)
        and (r.agent_id is None or r.agent_id != agent_id)
    ]
    users, agents = _names(
        db, {r.user_id for r in rows if r.user_id}, {r.agent_id for r in rows if r.agent_id}
    )
    out = []
    for r in rows:
        if r.user_id:
            out.append(
                Reader(
                    kind="user",
                    id=r.user_id,
                    name=users.get(r.user_id, "Teammate"),
                    last_read_at=r.last_read_at,
                )
            )
        else:
            out.append(
                Reader(
                    kind="agent",
                    id=r.agent_id,
                    name=agents.get(r.agent_id, "agent"),
                    last_read_at=r.last_read_at,
                )
            )
    return sorted(out, key=lambda x: x.last_read_at, reverse=True)


def channel_messages_with_readers(
    db: Session,
    actor: Actor,
    channel_id: uuid.UUID,
    *,
    limit: int = 50,
    cursor: str | None = None,
    with_readers: bool = True,
) -> tuple[list[ChannelMessageOut], str | None, list[Reader]]:
    channel, _ = _load_visible(db, actor, channel_id)
    limit = max(1, min(limit, MAX_PAGE))
    q = select(Message).where(Message.channel_id == channel.id)
    if cursor:
        ts, mid = decode_cursor(cursor)
        q = q.where(or_(Message.created_at < ts, and_(Message.created_at == ts, Message.id < mid)))
    rows = list(
        db.scalars(q.order_by(Message.created_at.desc(), Message.id.desc()).limit(limit + 1))
    )
    more = len(rows) > limit
    rows = rows[:limit]
    readers = readers_of(db, actor, channel) if with_readers else []
    return (
        _message_outs(db, rows, actor),
        encode_cursor(rows[-1].created_at, rows[-1].id) if more else None,
        readers,
    )


def _live_signal(db: Session, actor: Actor, channel: Channel, kind: str, state: str) -> None:
    """Ephemeral per-conversation signal (typing, viewing): no row, no audit, only a live event for
    the people who may see the conversation. Ids and names only, never message content."""
    user_id, agent_id = _me(actor)
    if user_id:
        name = db.scalar(select(User.display_name).where(User.id == user_id)) or "Teammate"
    else:
        name = actor.agent.name
    audience = None
    if channel.kind != "channel":
        audience = list(
            db.scalars(
                select(ChannelMember.user_id).where(
                    ChannelMember.channel_id == channel.id, ChannelMember.user_id.is_not(None)
                )
            )
        )
    event_dispatcher.notify(
        db,
        channel.workspace_id,
        kind,
        "channel",
        channel.id,
        {
            "actor": {
                "kind": "user" if user_id else "agent",
                "id": str(user_id or agent_id),
                "name": name,
            },
            "state": state,
        },
        audience=audience,
    )
    db.commit()


def set_viewing(db: Session, actor: Actor, channel_id: uuid.UUID, state: str) -> None:
    """ "Has this conversation open": read-level, so every role that can see it (viewers too)."""
    channel, _ = _load_visible(db, actor, channel_id)
    _live_signal(db, actor, channel, "channel.viewing", state)


def set_typing(db: Session, actor: Actor, channel_id: uuid.UUID, state: str) -> None:
    """Ephemeral "is typing / processing" signal: no audit row and nothing stored, only a live event
    for the people who may see the conversation. Writers only, like posting."""
    channel, role = _load_visible(db, actor, channel_id)
    _require_writer(role)
    _live_signal(db, actor, channel, "channel.typing", state)


def mark_read(db: Session, actor: Actor, channel_id: uuid.UUID) -> tuple[uuid.UUID, datetime]:
    """Moves only the caller's own cursor, so any role may do it."""
    channel, _ = _load_visible(db, actor, channel_id)
    now = db.scalar(select(func.now()))  # the database clock, like message timestamps
    _upsert_cursor(db, actor, channel.id, now)
    db.commit()
    return channel.id, now


# ---------------------------------------------------------------- agent mentions


def new_mentions(
    db: Session, agent: Agent, *, limit: int = 20, mark_seen: bool = True
) -> list[tuple[Channel, ChannelMessageOut]]:
    """Messages that name the agent (or everybody) or sit in a DM with it, newer than its cursor."""
    actor = Actor(agent=agent)
    since = agent.mentions_seen_at or agent.created_at
    visible = _visible_query(actor, agent.workspace_id).subquery()
    q = (
        select(Message, Channel)
        .join(Channel, Channel.id == Message.channel_id)
        .where(
            Channel.id.in_(select(visible.c.id)),
            Message.created_at > since,
            Message.sender_agent_id.is_distinct_from(agent.id),
            or_(Channel.kind == "dm", _mentions_me(actor)),
        )
        .order_by(Message.created_at, Message.id)
        .limit(max(1, min(limit, MAX_PAGE)))
    )
    pairs = db.execute(q).all()
    if not pairs:
        return []
    outs = _message_outs(db, [m for m, _ in pairs], actor)
    if mark_seen:
        agent.mentions_seen_at = pairs[-1][0].created_at
        db.commit()
    return [(ch, out) for (_, ch), out in zip(pairs, outs, strict=True)]
