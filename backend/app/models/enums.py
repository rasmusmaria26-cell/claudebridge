from enum import StrEnum


class WorkspaceRole(StrEnum):
    OWNER = "owner"
    ADMIN = "admin"
    MEMBER = "member"
    VIEWER = "viewer"


class AgentStatus(StrEnum):
    OFFLINE = "offline"
    ONLINE = "online"
    BUSY = "busy"
    IDLE = "idle"
    ERROR = "error"


class ProjectStatus(StrEnum):
    ACTIVE = "active"
    ARCHIVED = "archived"


class DeliveryStatus(StrEnum):
    QUEUED = "queued"
    DELIVERED = "delivered"
    READ = "read"
    FAILED = "failed"


class Priority(StrEnum):
    LOW = "low"
    NORMAL = "normal"
    HIGH = "high"
    URGENT = "urgent"


class TaskStatus(StrEnum):
    PENDING = "pending"
    ASSIGNED = "assigned"
    ACCEPTED = "accepted"
    RUNNING = "running"
    SUBMITTED = "submitted"
    REVIEWING = "reviewing"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    BLOCKED = "blocked"


class RunnerJobStatus(StrEnum):
    CLAIMED = "claimed"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"
    STALE = "stale"


class MemoryCategory(StrEnum):
    PROJECT_CONTEXT = "project_context"
    TECHNICAL_DECISION = "technical_decision"
    DISCOVERY = "discovery"
    ARCHITECTURE = "architecture"
    TASK_FINDING = "task_finding"
    LESSON_LEARNED = "lesson_learned"


class DecisionStatus(StrEnum):
    PROPOSED = "proposed"
    APPROVED = "approved"
    REJECTED = "rejected"
    SUPERSEDED = "superseded"


class ApprovalStatus(StrEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    EXPIRED = "expired"


class RiskLevel(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


class ActorType(StrEnum):
    USER = "user"
    AGENT = "agent"
    SYSTEM = "system"


class WorkflowStatus(StrEnum):
    DRAFT = "draft"
    RUNNING = "running"
    PAUSED = "paused"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class StepStatus(StrEnum):
    WAITING = "waiting"  # prerequisites not complete
    AWAITING_APPROVAL = "awaiting_approval"  # human checkpoint pending
    RUNNING = "running"  # task released
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    SKIPPED = "skipped"  # a prerequisite failed (on_failure=continue)


class FailurePolicy(StrEnum):
    FAIL_FAST = "fail_fast"  # one failed step cancels the rest
    CONTINUE = "continue"  # independent branches keep going; dependents are skipped


class GraphNodeType(StrEnum):
    TASK = "task"
    MEMORY = "memory"
    DECISION = "decision"
    AGENT = "agent"


class GraphRel(StrEnum):
    DEPENDS_ON = "depends_on"
    SUPERSEDES = "supersedes"
    DERIVED_FROM = "derived_from"
    IMPLEMENTS = "implements"
    RELATES_TO = "relates_to"
