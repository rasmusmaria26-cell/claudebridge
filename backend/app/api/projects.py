import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from app.api.agents import to_out as agent_out
from app.api.deps import AnyPrincipal, CurrentUser, DbSession, resolve_workspace_id
from app.schemas.agents import AgentOut
from app.schemas.projects import (
    ProjectAgentAddRequest,
    ProjectCreateRequest,
    ProjectOut,
    ProvisionAgentsRequest,
    ProvisionAgentsResponse,
    ProvisionedAgentOut,
)
from app.services import access, agent_service, project_service
from app.utils.errors import NotFoundError

router = APIRouter(prefix="/projects", tags=["projects"])


@router.post("", response_model=ProjectOut, status_code=status.HTTP_201_CREATED)
def create_project(body: ProjectCreateRequest, user: CurrentUser, db: DbSession) -> ProjectOut:
    project = project_service.create_project(
        db,
        user,
        workspace_id=body.workspace_id,
        name=body.name,
        description=body.description,
        repository_url=body.repository_url,
        orchestrator_agent_id=body.orchestrator_agent_id,
    )
    return ProjectOut.model_validate(project)


@router.get("", response_model=list[ProjectOut])
def list_projects(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: Annotated[uuid.UUID | None, Query()] = None,
) -> list[ProjectOut]:
    ws = resolve_workspace_id(db, principal, workspace_id)
    if principal.agent is not None:  # agents only see projects they belong to
        projects = project_service.list_for_agent(db, principal.agent)
    else:
        projects = project_service.list_for_workspace(db, ws)
    return [ProjectOut.model_validate(p) for p in projects]


def _project_for(db, principal, project_id: uuid.UUID):
    from app.models import Project

    project = db.get(Project, project_id)
    if project is None:
        raise NotFoundError("Project not found")
    if principal.agent is not None:
        access.require_agent_project_access(db, principal.agent, project_id)
    else:
        access.require_workspace_role(db, principal.user, project.workspace_id)
    return project


@router.get("/{project_id}", response_model=ProjectOut)
def get_project(project_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ProjectOut:
    return ProjectOut.model_validate(_project_for(db, principal, project_id))


@router.get("/{project_id}/agents", response_model=list[AgentOut])
def project_agents(project_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> list[AgentOut]:
    project = _project_for(db, principal, project_id)
    agents = project_service.list_agents(db, project.workspace_id, project_id)
    owners = agent_service.owner_names(db, agents)
    return [agent_out(a, owner_name=owners.get(a.owner_id)) for a in agents]


@router.post("/{project_id}/agents", status_code=status.HTTP_204_NO_CONTENT)
def add_project_agent(
    project_id: uuid.UUID, body: ProjectAgentAddRequest, user: CurrentUser, db: DbSession
) -> None:
    from app.models import Project

    project = db.get(Project, project_id)
    if project is None or access.user_role(db, user, project.workspace_id) is None:
        raise NotFoundError("Project not found")
    project_service.add_agent(
        db,
        user,
        workspace_id=project.workspace_id,
        project_id=project_id,
        agent_id=body.agent_id,
        permissions=body.permissions,
    )


@router.post("/{project_id}/provision-agents", response_model=ProvisionAgentsResponse)
def provision_project_agents(
    project_id: uuid.UUID,
    body: ProvisionAgentsRequest,
    user: CurrentUser,
    db: DbSession,
) -> ProvisionAgentsResponse:
    from app.models import Project

    project = db.get(Project, project_id)
    if project is None or access.user_role(db, user, project.workspace_id) is None:
        raise NotFoundError("Project not found")
    updated, provisioned = project_service.provision_agents(
        db,
        user,
        project_id=project_id,
        orchestrator_agent_id=body.orchestrator_agent_id,
        specs=body.specs,
    )
    return ProvisionAgentsResponse(
        project=ProjectOut.model_validate(updated),
        provisioned=[
            ProvisionedAgentOut(agent=agent_out(agent), hosting=hosting, reason=reason)
            for agent, hosting, reason in provisioned
        ],
    )
