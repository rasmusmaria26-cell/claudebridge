import re
import uuid

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import Agent, Project, ProjectAgent, User
from app.models.enums import ActorType, WorkspaceRole
from app.schemas.projects import SubagentSpec
from app.services import access, agent_service, audit_service
from app.utils.errors import AppError, ConflictError, NotFoundError


def _validate_orchestrator(
    db: Session, workspace_id: uuid.UUID, orchestrator_agent_id: uuid.UUID
) -> Agent:
    orchestrator = access.get_agent_in_workspace(db, orchestrator_agent_id, workspace_id)
    if orchestrator.commander_id is not None:
        raise ConflictError("A sub-agent cannot be assigned as project orchestrator")
    return orchestrator


def create_project(
    db: Session,
    user: User,
    *,
    workspace_id: uuid.UUID,
    name: str,
    description: str | None,
    repository_url: str | None,
    orchestrator_agent_id: uuid.UUID | None = None,
) -> Project:
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    if orchestrator_agent_id is not None:
        _validate_orchestrator(db, workspace_id, orchestrator_agent_id)
    project = Project(
        workspace_id=workspace_id,
        name=name,
        description=description,
        repository_url=repository_url,
        orchestrator_agent_id=orchestrator_agent_id,
    )
    db.add(project)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("A project with this name already exists") from None
    if orchestrator_agent_id is not None:
        db.add(
            ProjectAgent(
                project_id=project.id,
                agent_id=orchestrator_agent_id,
                permissions={"can_review": True},
            )
        )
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


def _slug_prefix(name: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return (cleaned or "proj")[:24]


def _next_unique_name(used: set[str], base: str) -> str:
    candidate = base[:120]
    if candidate not in used:
        used.add(candidate)
        return candidate
    idx = 2
    while True:
        suffix = f"-{idx}"
        candidate = f"{base[: 120 - len(suffix)]}{suffix}"
        if candidate not in used:
            used.add(candidate)
            return candidate
        idx += 1


def provision_agents(
    db: Session,
    user: User,
    *,
    project_id: uuid.UUID,
    orchestrator_agent_id: uuid.UUID,
    specs: list[SubagentSpec],
) -> tuple[Project, list[tuple[Agent, str, str]]]:
    """Assigns a unit commander as project orchestrator and provisions host-bound sub-agents."""
    project = db.get(Project, project_id)
    if project is None:
        raise NotFoundError("Project not found")
    access.require_workspace_role(db, user, project.workspace_id, WorkspaceRole.MEMBER)
    orchestrator = _validate_orchestrator(db, project.workspace_id, orchestrator_agent_id)
    total = sum(spec.count for spec in specs)
    if total > 10:
        raise AppError(
            "At most 10 sub-agents may be provisioned in one request", code="validation_error"
        )

    project.orchestrator_agent_id = orchestrator.id
    link = db.get(ProjectAgent, (project.id, orchestrator.id))
    if link is None:
        db.add(
            ProjectAgent(
                project_id=project.id, agent_id=orchestrator.id, permissions={"can_review": True}
            )
        )
    db.flush()

    used_names = set(
        db.scalars(select(Agent.name).where(Agent.workspace_id == project.workspace_id))
    )
    proj_slug = _slug_prefix(project.name)
    provisioned: list[tuple[Agent, str, str]] = []
    for spec in specs:
        base_prefix = (spec.name_prefix or f"{proj_slug}-{spec.executor}").strip()
        for idx in range(1, spec.count + 1):
            raw_base = (
                base_prefix if spec.count == 1 and spec.name_prefix else f"{base_prefix}-{idx}"
            )
            name = _next_unique_name(used_names, raw_base)
            agent, _token, hosting, reason = agent_service.register_subagent(
                db,
                orchestrator,
                name=name,
                role=spec.role,
                description=f"Provisioned {spec.executor} sub-agent for project {project.name}",
                capabilities={spec.executor: True},
                project_id=project.id,
                executor=spec.executor,
            )
            provisioned.append((agent, hosting, reason))

    audit_service.record(
        db,
        action="project.orchestrator_configured",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=project.workspace_id,
        resource_type="project",
        resource_id=project.id,
        meta={
            "orchestrator_agent_id": str(orchestrator.id),
            "provisioned_ids": [str(a.id) for a, _, _ in provisioned],
        },
    )
    db.commit()
    db.refresh(project)
    return project, provisioned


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
