import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from app.api.deps import AnyPrincipal, DbSession, resolve_workspace_id
from app.models.enums import DecisionStatus, MemoryCategory
from app.schemas.memory import (
    DecisionCreateRequest,
    DecisionOut,
    MemoryCreateRequest,
    MemoryHistory,
    MemoryOut,
    MemoryUpdateRequest,
)
from app.services import memory_service
from app.services.presenters import memory_out

router = APIRouter(tags=["memory"])


@router.post("/memory", response_model=MemoryOut, status_code=status.HTTP_201_CREATED)
def create_memory(body: MemoryCreateRequest, principal: AnyPrincipal, db: DbSession) -> MemoryOut:
    m = memory_service.save_memory(
        db,
        principal,
        project_id=body.project_id,
        category=body.category,
        title=body.title,
        content=body.content,
        meta=body.metadata,
    )
    return memory_out(m)


@router.get("/memory/search", response_model=list[MemoryOut])
def search_memory(
    principal: AnyPrincipal,
    db: DbSession,
    q: str | None = None,
    workspace_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    category: Annotated[list[MemoryCategory] | None, Query()] = None,
    include_history: bool = False,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> list[MemoryOut]:
    ws = resolve_workspace_id(db, principal, workspace_id)
    hits = memory_service.search(
        db,
        principal,
        workspace_id=ws,
        query=q,
        project_id=project_id,
        categories=category,
        include_history=include_history,
        limit=limit,
    )
    return [memory_out(h.memory, h.score) for h in hits]


@router.get("/memory/{memory_id}", response_model=MemoryOut)
def get_memory(memory_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> MemoryOut:
    return memory_out(memory_service.get_memory(db, principal, memory_id))


@router.get("/memory/{memory_id}/history", response_model=MemoryHistory)
def memory_history(memory_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> MemoryHistory:
    return MemoryHistory(
        versions=[memory_out(m) for m in memory_service.history(db, principal, memory_id)]
    )


@router.post(
    "/memory/{memory_id}/versions", response_model=MemoryOut, status_code=status.HTTP_201_CREATED
)
def update_memory(
    memory_id: uuid.UUID, body: MemoryUpdateRequest, principal: AnyPrincipal, db: DbSession
) -> MemoryOut:
    m = memory_service.update_memory(
        db,
        principal,
        memory_id,
        title=body.title,
        content=body.content,
        meta=body.metadata,
        expected_version=body.expected_version,
    )
    return memory_out(m)


@router.get("/projects/{project_id}/context")
def project_context(project_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> dict:
    return memory_service.project_context(db, principal, project_id)


@router.post(
    "/projects/{project_id}/decisions",
    response_model=DecisionOut,
    status_code=status.HTTP_201_CREATED,
)
def propose_decision(
    project_id: uuid.UUID, body: DecisionCreateRequest, principal: AnyPrincipal, db: DbSession
) -> DecisionOut:
    d = memory_service.record_decision(
        db,
        principal,
        project_id=project_id,
        title=body.title,
        description=body.description,
        rationale=body.rationale,
        supersedes_id=body.supersedes_id,
    )
    return DecisionOut.model_validate(d)


@router.get("/projects/{project_id}/decisions", response_model=list[DecisionOut])
def list_decisions(
    project_id: uuid.UUID,
    principal: AnyPrincipal,
    db: DbSession,
    status_filter: Annotated[list[DecisionStatus] | None, Query(alias="status")] = None,
) -> list[DecisionOut]:
    rows = memory_service.get_decisions(
        db, principal, project_id=project_id, statuses=status_filter
    )
    return [DecisionOut.model_validate(d) for d in rows]


@router.post("/decisions/{decision_id}/approve", response_model=DecisionOut)
def approve_decision(decision_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> DecisionOut:
    return DecisionOut.model_validate(memory_service.approve_decision(db, principal, decision_id))


@router.post("/decisions/{decision_id}/reject", response_model=DecisionOut)
def reject_decision(decision_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> DecisionOut:
    return DecisionOut.model_validate(memory_service.reject_decision(db, principal, decision_id))
