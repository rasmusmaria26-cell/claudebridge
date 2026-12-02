"""Persistence and constraint tests against real PostgreSQL."""

import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import DataError, IntegrityError

from app.models import (
    Agent,
    Approval,
    AuditLog,
    Decision,
    Memory,
    Message,
    Project,
    ProjectAgent,
    RunnerJob,
    Task,
    TaskDependency,
    TaskEvent,
    TaskResult,
    User,
    Workspace,
    WorkspaceMember,
)
from app.models.enums import (
    ActorType,
    AgentStatus,
    DeliveryStatus,
    MemoryCategory,
    RunnerJobStatus,
    TaskStatus,
    WorkspaceRole,
)


def make_world(db):
    user = User(email="o@example.com", password_hash="x", display_name="Owner")
    db.add(user)
    db.flush()
    ws = Workspace(name="ws", owner_id=user.id)
    db.add(ws)
    db.flush()
    alpha = Agent(workspace_id=ws.id, owner_id=user.id, name="alpha")
    beta = Agent(workspace_id=ws.id, owner_id=user.id, name="beta")
    project = Project(workspace_id=ws.id, name="p1")
    db.add_all([alpha, beta, project])
    db.flush()
    return user, ws, alpha, beta, project


def test_all_entities_persist_and_round_trip(db):
    user, ws, alpha, beta, project = make_world(db)
    db.add(WorkspaceMember(workspace_id=ws.id, user_id=user.id, role=WorkspaceRole.OWNER))
    db.add(ProjectAgent(project_id=project.id, agent_id=alpha.id, permissions={"write": True}))
    msg = Message(
        workspace_id=ws.id,
        sender_agent_id=alpha.id,
        receiver_agent_id=beta.id,
        content={"text": "hi"},
        project_id=project.id,
    )
    task = Task(
        project_id=project.id,
        created_by_agent_id=alpha.id,
        title="t",
        acceptance_criteria=["a", "b"],
    )
    db.add_all([msg, task])
    db.flush()
    db.add_all(
        [
            TaskEvent(
                task_id=task.id, agent_id=alpha.id, event_type="created", event_data={"k": 1}
            ),
            TaskResult(task_id=task.id, agent_id=beta.id, result_summary="done", git_commit="abc"),
            RunnerJob(agent_id=beta.id, task_id=task.id),
            Memory(
                workspace_id=ws.id,
                project_id=project.id,
                created_by_agent_id=alpha.id,
                category=MemoryCategory.ARCHITECTURE,
                title="Auth design",
                content="We use rotating refresh tokens",
                meta={"src": "test"},
            ),
            Decision(
                project_id=project.id, proposed_by_agent_id=alpha.id, title="d", description="x"
            ),
            Approval(
                workspace_id=ws.id,
                task_id=task.id,
                requested_by_agent_id=alpha.id,
                action_type="git_push",
                action_details={"branch": "x"},
            ),
            AuditLog(
                workspace_id=ws.id,
                actor_type=ActorType.AGENT,
                actor_id=alpha.id,
                action="task.created",
                meta={"a": 1},
            ),
        ]
    )
    db.commit()

    db.expire_all()
    got = db.get(Task, task.id)
    assert got.status == TaskStatus.PENDING
    assert got.acceptance_criteria == ["a", "b"]
    assert got.timeout_seconds == 1800 and got.max_turns == 20
    assert db.get(Agent, alpha.id).status == AgentStatus.OFFLINE
    assert db.get(Message, msg.id).delivery_status == DeliveryStatus.QUEUED
    assert db.get(Message, msg.id).content == {"text": "hi"}


def test_timestamps_are_timezone_aware_utc(db):
    user, *_ = make_world(db)
    db.commit()
    created = db.get(User, user.id).created_at
    assert created.tzinfo is not None
    assert created.utcoffset() == timedelta(0)


def test_foreign_key_violation_rejected(db):
    db.add(Workspace(name="orphan", owner_id=uuid.uuid4()))
    with pytest.raises(IntegrityError):
        db.commit()


def test_unique_email(db):
    db.add(User(email="dup@example.com", password_hash="x", display_name="a"))
    db.commit()
    db.add(User(email="dup@example.com", password_hash="y", display_name="b"))
    with pytest.raises(IntegrityError):
        db.commit()


def test_unique_agent_name_per_workspace_but_not_across(db):
    user, ws, *_ = make_world(db)
    ws2 = Workspace(name="ws2", owner_id=user.id)
    db.add(ws2)
    db.flush()
    db.add(Agent(workspace_id=ws2.id, owner_id=user.id, name="alpha"))  # other ws: allowed
    db.commit()
    db.add(Agent(workspace_id=ws.id, owner_id=user.id, name="alpha"))  # same ws: rejected
    with pytest.raises(IntegrityError):
        db.commit()


def test_message_idempotency_key_unique_per_sender_only_when_set(db):
    _, ws, alpha, beta, _ = make_world(db)
    db.commit()

    def msg(key):
        return Message(
            workspace_id=ws.id,
            sender_agent_id=alpha.id,
            receiver_agent_id=beta.id,
            idempotency_key=key,
        )

    db.add_all([msg(None), msg(None)])  # NULL keys never conflict
    db.commit()
    db.add(msg("k1"))
    db.commit()
    db.add(msg("k1"))
    with pytest.raises(IntegrityError):
        db.commit()


def test_message_cannot_be_sent_to_self(db):
    _, ws, alpha, _, _ = make_world(db)
    db.add(Message(workspace_id=ws.id, sender_agent_id=alpha.id, receiver_agent_id=alpha.id))
    with pytest.raises(IntegrityError):
        db.commit()


def test_task_check_constraints(db):
    *_, project = make_world(db)
    db.add(Task(project_id=project.id, title="bad", timeout_seconds=0))
    with pytest.raises(IntegrityError):
        db.commit()


def test_invalid_enum_value_rejected_by_database(db):
    *_, project = make_world(db)
    db.commit()
    with pytest.raises((IntegrityError, DataError)):
        db.execute(
            text("INSERT INTO tasks (project_id, title, status) VALUES (:p, 't', 'bogus')"),
            {"p": project.id},
        )
        db.commit()


def test_task_dependency_unique_and_no_self(db):
    *_, project = make_world(db)
    t1, t2 = Task(project_id=project.id, title="1"), Task(project_id=project.id, title="2")
    db.add_all([t1, t2])
    db.flush()
    db.add(TaskDependency(task_id=t2.id, depends_on_task_id=t1.id))
    db.commit()
    db.add(TaskDependency(task_id=t2.id, depends_on_task_id=t1.id))
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
    db.add(TaskDependency(task_id=t1.id, depends_on_task_id=t1.id))
    with pytest.raises(IntegrityError):
        db.commit()


def test_only_one_active_runner_job_per_task(db):
    _, _, alpha, beta, project = make_world(db)
    task = Task(project_id=project.id, title="t")
    db.add(task)
    db.flush()
    db.add(RunnerJob(agent_id=alpha.id, task_id=task.id, attempt_number=1))
    db.commit()
    db.add(RunnerJob(agent_id=beta.id, task_id=task.id, attempt_number=2))  # duplicate claim
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
    # Once the first job finishes, a retry attempt may be claimed.
    first = db.scalar(select(RunnerJob))
    first.status = RunnerJobStatus.FAILED
    db.commit()
    db.add(RunnerJob(agent_id=beta.id, task_id=task.id, attempt_number=2))
    db.commit()


def test_memory_requires_creator_and_full_text_search_works(db):
    _, ws, alpha, _, project = make_world(db)
    db.commit()
    db.add(
        Memory(
            workspace_id=ws.id,
            project_id=project.id,
            category=MemoryCategory.DISCOVERY,
            title="x",
            content="y",
        )
    )
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
    db.add(
        Memory(
            workspace_id=ws.id,
            project_id=project.id,
            created_by_agent_id=alpha.id,
            category=MemoryCategory.DISCOVERY,
            title="Token rotation",
            content="Refresh tokens rotate on every use",
        )
    )
    db.commit()
    hit = db.scalar(
        text(
            "SELECT title FROM memory WHERE search_vector @@ plainto_tsquery('english', 'rotating tokens')"
        )
    )
    assert hit == "Token rotation"


def test_transaction_rollback_discards_everything(db):
    user = User(email="rb@example.com", password_hash="x", display_name="rb")
    db.add(user)
    db.flush()
    db.add(Workspace(name="w", owner_id=user.id))
    db.rollback()
    assert db.scalar(select(User).where(User.email == "rb@example.com")) is None


def test_deleting_workspace_cascades(db):
    _, ws, *_ = make_world(db)
    db.commit()
    db.delete(ws)
    db.commit()
    assert db.scalar(select(Agent)) is None
    assert db.scalar(select(Project)) is None
