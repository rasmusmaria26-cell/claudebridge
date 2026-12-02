import uuid

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import Agent, Project, ProjectAgent, User
from app.models.enums import ActorType, WorkspaceRole
from app.services import access, audit_service
from app.utils.errors import ConflictError


def create_project(
    db: Session,
    user: User,
    *,
    workspace_id: uuid.UUID,
    name: str,
    description: str | None,
    repository_url: str | None,
) -> Project:
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    project = Project(
        workspace_id=workspace_id, name=name, description=description, repository_url=repository_url
    )
    db.add(project)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("A project with this name already exists") from None
    audit_service.record(
        db,
        action="project.created",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace_id,
        resource_type="project",
        resource_id=project.id,
    )
    db.commit()
    return project


def list_for_workspace(db: Session, workspace_id: uuid.UUID) -> list[Project]:
    return list(
        db.scalars(
            select(Project).where(Project.workspace_id == workspace_id).order_by(Project.created_at)
        )
    )


def list_for_agent(db: Session, agent: Agent) -> list[Project]:
    return list(
        db.scalars(
            select(Project)
            .join(ProjectAgent, ProjectAgent.project_id == Project.id)
            .where(ProjectAgent.agent_id == agent.id, Project.workspace_id == agent.workspace_id)
            .order_by(Project.created_at)
        )
    )


def add_agent(
    db: Session,
    user: User,
    *,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID,
    agent_id: uuid.UUID,
    permissions: dict,
) -> ProjectAgent:
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    access.get_project_in_workspace(db, project_id, workspace_id)
    access.get_agent_in_workspace(db, agent_id, workspace_id)
    link = db.get(ProjectAgent, (project_id, agent_id))
    if link is None:
        link = ProjectAgent(project_id=project_id, agent_id=agent_id, permissions=permissions)
        db.add(link)
    else:
        link.permissions = permissions
    audit_service.record(
        db,
        action="project.agent_added",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace_id,
        resource_type="project",
        resource_id=project_id,
        meta={"agent_id": str(agent_id)},
    )
    db.commit()
    return link


def list_agents(db: Session, workspace_id: uuid.UUID, project_id: uuid.UUID) -> list[Agent]:
    access.get_project_in_workspace(db, project_id, workspace_id)
    return list(
        db.scalars(
            select(Agent)
            .join(ProjectAgent, ProjectAgent.agent_id == Agent.id)
            .where(ProjectAgent.project_id == project_id)
            .order_by(Agent.name)
        )
    )
