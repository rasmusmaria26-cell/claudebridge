import uuid
from dataclasses import dataclass

from app.models import Agent, User
from app.models.enums import ActorType


@dataclass
class Actor:
    """The authenticated caller: a dashboard user or an agent. Built only from a verified credential."""

    user: User | None = None
    agent: Agent | None = None

    @property
    def actor_type(self) -> ActorType:
        return ActorType.AGENT if self.agent is not None else ActorType.USER

    @property
    def actor_id(self) -> uuid.UUID:
        return self.agent.id if self.agent is not None else self.user.id

    @property
    def agent_id(self) -> uuid.UUID | None:
        return self.agent.id if self.agent is not None else None
