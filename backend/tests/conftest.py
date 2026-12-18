"""Test harness. Uses a real PostgreSQL database (never in-memory/SQLite).

A dedicated `<db>_test` database is dropped/recreated each session and migrated with Alembic,
so tests also exercise the migration. Tables are truncated between tests.
"""

import os

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, make_url

from app.config import Settings

_dev_url = make_url(Settings().database_url)
# Per-process database so concurrent pytest runs (several developers/agents on one Postgres)
# never drop each other's database.
TEST_DB_NAME = f"{_dev_url.database}_test_{os.getpid()}"
TEST_URL = _dev_url.set(database=TEST_DB_NAME)

# Must happen before app.database.session is imported (it builds the engine at import time).
os.environ["DATABASE_URL"] = TEST_URL.render_as_string(hide_password=False)
os.environ["APP_ENV"] = "test"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.config import get_settings  # noqa: E402

get_settings.cache_clear()

from app.database.base import Base  # noqa: E402
from app.database.session import SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402


def recreate_database(name: str) -> URL:
    admin = create_engine(_dev_url.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    return _dev_url.set(database=name)


def drop_database(name: str) -> None:
    admin = create_engine(_dev_url.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
    admin.dispose()


def alembic_config(url: URL) -> Config:
    cfg = Config(os.path.join(os.path.dirname(__file__), "..", "alembic.ini"))
    cfg.set_main_option(
        "script_location", os.path.join(os.path.dirname(__file__), "..", "migrations")
    )
    cfg.set_main_option(
        "sqlalchemy.url", url.render_as_string(hide_password=False).replace("%", "%%")
    )
    return cfg


@pytest.fixture(scope="session", autouse=True)
def _database():
    url = recreate_database(TEST_DB_NAME)
    command.upgrade(alembic_config(url), "head")
    yield
    engine.dispose()
    drop_database(TEST_DB_NAME)


@pytest.fixture(autouse=True)
def _clean_tables():
    yield
    names = ", ".join(f'"{t.name}"' for t in Base.metadata.sorted_tables)
    with engine.begin() as conn:
        conn.execute(text(f"TRUNCATE {names} RESTART IDENTITY CASCADE"))


@pytest.fixture
def db():
    with SessionLocal() as session:
        yield session


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture(scope="session")
def live_server():
    """The real ASGI app served over HTTP on a free port (for MCP Streamable HTTP tests)."""
    import socket
    import threading
    import time

    import uvicorn

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.1)
    assert server.started, "live server failed to start"
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=10)


@pytest.fixture(autouse=True)
def _runner_capability_probe_never_runs_the_fake_cli(monkeypatch):
    """The runner probes `claude --help`; here "claude" is a fake that would act on any invocation."""
    try:
        from claude_bridge_runner import claude_executor
    except ImportError:  # the runner package is only on the path for the integration tests
        return
    monkeypatch.setattr(claude_executor, "claude_supports_isolation", lambda command: True)
