"""One-call hook sync: presence heartbeat + newly queued messages + open assigned tasks.

Built for an interactive Claude Code hook (UserPromptSubmit) that must stay fast. Only *newly
queued* messages are returned (and transitioned queued -> delivered, audited like inbox()); messages
already delivered but still unread are only counted, so they are not re-injected on every prompt.
"""

from dataclasses import dataclass, field

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.models import Agent, Channel, Message, Task
from app.models.enums import ActorType, AgentStatus, DeliveryStatus, TaskStatus
from app.schemas.channels import ChannelMessageOut
from app.services import agent_service, audit_service, channel_service, message_service

# Work that still needs this agent's attention. A rejected task returns to ASSIGNED, so rework
# shows up here without special handling.
OPEN_TASK_STATUSES = (TaskStatus.ASSIGNED, TaskStatus.ACCEPTED, TaskStatus.RUNNING)


@dataclass
class SyncResult:
    agent: Agent
    unread_count: int | None
    new_messages: list[Message]
    tasks: list[Task]
    # Team-chat @mentions and DMs the agent has not been shown yet (each is shown once).
    new_mentions: list[tuple[Channel, ChannelMessageOut]] = field(default_factory=list)


def _unread_count(db: Session, agent: Agent) -> int:
    return (
        db.scalar(
            select(func.count())
            .select_from(Message)
            .where(
                Message.receiver_agent_id == agent.id,
                Message.delivery_status.in_([DeliveryStatus.QUEUED, DeliveryStatus.DELIVERED]),
            )
        )
        or 0
    )


def _fetch_messages(db: Session, agent: Agent, *, all_unread: bool, limit: int) -> list[Message]:
    wanted = (
        [DeliveryStatus.QUEUED, DeliveryStatus.DELIVERED] if all_unread else [DeliveryStatus.QUEUED]
    )
    rows = list(
        db.scalars(
            select(Message)
            .where(Message.receiver_agent_id == agent.id, Message.delivery_status.in_(wanted))
            .order_by(Message.created_at, Message.id)
            .limit(limit)
        )
    )
    queued_ids = [m.id for m in rows if m.delivery_status == DeliveryStatus.QUEUED]
    if queued_ids:
        db.execute(
            update(Message)
            .where(Message.id.in_(queued_ids), Message.delivery_status == DeliveryStatus.QUEUED)
            .values(delivery_status=DeliveryStatus.DELIVERED, delivered_at=message_service._now())
        )
        audit_service.record(
            db,
            action="message.delivered",
            actor_type=ActorType.AGENT,
            actor_id=agent.id,
            workspace_id=agent.workspace_id,
            resource_type="message",
            meta={"count": len(queued_ids), "via": "sync"},
        )
        db.commit()
        for m in rows:
            db.refresh(m)
    return rows


def _open_tasks(db: Session, agent: Agent, limit: int) -> list[Task]:
    return list(
        db.scalars(
            select(Task)
            .where(Task.assigned_agent_id == agent.id, Task.status.in_(OPEN_TASK_STATUSES))
            .order_by(Task.created_at, Task.id)
            .limit(limit)
        )
    )


def sync(
    db: Session,
    agent: Agent,
    *,
    status: AgentStatus,
    runner_version: str | None,
    health: dict,
    include_pending: bool = True,
    all_unread: bool = False,
    limit: int = 20,
) -> SyncResult:
    agent_service.heartbeat(db, agent, status=status, runner_version=runner_version, health=health)
    if not include_pending:
        return SyncResult(agent, None, [], [])
    messages = _fetch_messages(db, agent, all_unread=all_unread, limit=limit)
    return SyncResult(
        agent,
        _unread_count(db, agent),
        messages,
        _open_tasks(db, agent, limit),
        channel_service.new_mentions(db, agent, limit=limit),
    )
