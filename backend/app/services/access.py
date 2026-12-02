"""Shared authorization helpers. Every service/route funnels through these."""

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Agent, Project, ProjectAgent, User, WorkspaceMember
from app.models.enums import WorkspaceRole
from app.services.actor import Actor
from app.utils.errors import NotFoundError, PermissionDenied

_RANK = {
    WorkspaceRole.VIEWER: 0,
    WorkspaceRole.MEMBER: 1,
    WorkspaceRole.ADMIN: 2,
    WorkspaceRole.OWNER: 3,
}


def user_role(db: Session, user: User, workspace_id: uuid.UUID) -> WorkspaceRole | None:
    return db.scalar(
        select(WorkspaceMember.role).where(
            WorkspaceMember.user_id == user.id, WorkspaceMember.workspace_id == workspace_id
        )
    )


def require_workspace_role(
    db: Session, user: User, workspace_id: uuid.UUID, minimum: WorkspaceRole = WorkspaceRole.VIEWER
) -> WorkspaceRole:
    role = user_role(db, user, workspace_id)
    # Non-members get 404 so workspace existence is not leaked across tenants.
    if role is None:
        raise NotFoundError("Workspace not found")
    if _RANK[role] < _RANK[minimum]:
        raise PermissionDenied(f"Requires workspace role '{minimum.value}' or higher")
    return role


def get_agent_in_workspace(db: Session, agent_id: uuid.UUID, workspace_id: uuid.UUID) -> Agent:
    agent = db.get(Agent, agent_id)
    if agent is None or agent.workspace_id != workspace_id:
        raise NotFoundError("Agent not found")
    return agent


def get_project_in_workspace(
    db: Session, project_id: uuid.UUID, workspace_id: uuid.UUID
) -> Project:
    project = db.get(Project, project_id)
    if project is None or project.workspace_id != workspace_id:
        raise NotFoundError("Project not found")
    return project


def agent_in_project(db: Session, agent_id: uuid.UUID, project_id: uuid.UUID) -> bool:
    return (
        db.scalar(
            select(ProjectAgent.agent_id).where(
                ProjectAgent.agent_id == agent_id, ProjectAgent.project_id == project_id
            )
        )
        is not None
    )


def require_agent_project_access(db: Session, agent: Agent, project_id: uuid.UUID) -> Project:
    """The agent must belong to the project, and the project to the agent's workspace."""
    project = db.get(Project, project_id)
    if project is None or project.workspace_id != agent.workspace_id:
        raise NotFoundError("Project not found")
    if not agent_in_project(db, agent.id, project_id):
        raise PermissionDenied("Agent is not a member of this project")
    return project


def can_manage_agent(db: Session, user: User, agent: Agent) -> bool:
    role = user_role(db, user, agent.workspace_id)
    if role is None:
        return False
    return agent.owner_id == user.id or _RANK[role] >= _RANK[WorkspaceRole.ADMIN]


def project_for_actor(db: Session, actor: Actor, project_id: uuid.UUID, *, write: bool) -> Project:
    """Project the actor may access: agents must be project members, users workspace members."""
    if actor.agent is not None:
        return require_agent_project_access(db, actor.agent, project_id)
    project = db.get(Project, project_id)
    if project is None:
        raise NotFoundError("Project not found")
    minimum = WorkspaceRole.MEMBER if write else WorkspaceRole.VIEWER
    require_workspace_role(db, actor.user, project.workspace_id, minimum)
    return project
