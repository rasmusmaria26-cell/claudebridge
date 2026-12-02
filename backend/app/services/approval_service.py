"""Human approval requests (for sensitive actions and workflow checkpoints)."""

import json
import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Approval, Task
from app.models.enums import ApprovalStatus, RiskLevel, WorkspaceRole
from app.services import access, audit_service, workflow_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from app.utils.secrets_scan import find_secret

_MAX_DETAILS_BYTES = 16_000


def request_approval(
    db: Session,
    actor: Actor,
    *,
    action_type: str,
    action_details: dict,
    risk_level: RiskLevel = RiskLevel.MEDIUM,
    task_id: uuid.UUID | None = None,
    workspace_id: uuid.UUID | None = None,
) -> Approval:
    """Agents (or users) ask a human to approve a sensitive action. Nothing executes here."""
    if actor.agent is not None:
        ws = actor.agent.workspace_id
    else:
        if workspace_id is None:
            raise AppError("workspace_id is required", code="workspace_required")
        access.require_workspace_role(db, actor.user, workspace_id, WorkspaceRole.MEMBER)
        ws = workspace_id
    blob = json.dumps(action_details, default=str)
    if len(blob) > _MAX_DETAILS_BYTES:
        raise AppError("action_details too large", code="content_too_large")
    if find_secret(action_type, blob):
        raise AppError("Do not include credentials in approval requests", code="secret_detected")
    if task_id:
        task = db.get(Task, task_id)
        if task is None:
            raise NotFoundError("Task not found")
        project = access.project_for_actor(db, actor, task.project_id, write=False)
        if project.workspace_id != ws:
            raise NotFoundError("Task not found")
    approval = Approval(
        workspace_id=ws,
        task_id=task_id,
        requested_by_agent_id=actor.agent_id,
        action_type=action_type,
        action_details=action_details,
        risk_level=risk_level,
    )
    db.add(approval)
    db.flush()
    audit_service.record(
        db,
        action="approval.requested",
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=ws,
        resource_type="approval",
        resource_id=approval.id,
        meta={"action_type": action_type, "risk": risk_level.value},
    )
    db.commit()
    return approval


def get_approval(db: Session, actor: Actor, approval_id: uuid.UUID) -> Approval:
    approval = db.get(Approval, approval_id)
    if approval is None:
        raise NotFoundError("Approval not found")
    if actor.agent is not None:
        if approval.workspace_id != actor.agent.workspace_id:
            raise NotFoundError("Approval not found")
        if approval.requested_by_agent_id != actor.agent.id:
            raise PermissionDenied("You can only view your own approval requests")
    else:
        access.require_workspace_role(db, actor.user, approval.workspace_id)
    return approval


def list_approvals(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    statuses: list[ApprovalStatus] | None = None,
    limit: int = 50,
) -> list[Approval]:
    q = select(Approval).where(Approval.workspace_id == workspace_id)
    if actor.agent is not None:
        q = q.where(Approval.requested_by_agent_id == actor.agent.id)
    if statuses:
        q = q.where(Approval.status.in_(statuses))
    return list(db.scalars(q.order_by(Approval.created_at.desc()).limit(max(1, min(limit, 100)))))


def decide(db: Session, actor: Actor, approval_id: uuid.UUID, approve: bool) -> Approval:
    """Only a human workspace member decides; the requester can never approve itself."""
    if actor.user is None:
        raise PermissionDenied("Only a human can approve or reject requests")
    approval = db.scalar(select(Approval).where(Approval.id == approval_id).with_for_update())
    if approval is None:
        raise NotFoundError("Approval not found")
    access.require_workspace_role(db, actor.user, approval.workspace_id, WorkspaceRole.MEMBER)
    target = ApprovalStatus.APPROVED if approve else ApprovalStatus.REJECTED
    if approval.status == target:
        return approval  # idempotent
    if approval.status != ApprovalStatus.PENDING:
        raise ConflictError(
            f"Approval is already {approval.status.value}", code="invalid_transition"
        )
    approval.status = target
    approval.reviewed_by_user_id = actor.user.id
    approval.reviewed_at = datetime.now(UTC)
    audit_service.record(
        db,
        action="approval.approved" if approve else "approval.rejected",
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=approval.workspace_id,
        resource_type="approval",
        resource_id=approval.id,
        meta={"action_type": approval.action_type},
    )
    db.commit()
    workflow_service.advance_for_approval(db, approval.id)  # no-op unless it gates a workflow step
    db.refresh(approval)
    return approval
