"""Optional DB settings: defaults keep today's behaviour, overrides apply only when set."""

from fastapi.testclient import TestClient

from app.config import Settings
from app.core import event_dispatcher
from app.main import app


def test_direct_url_falls_back_to_database_url(monkeypatch):
    monkeypatch.delenv("DIRECT_DATABASE_URL", raising=False)
    s = Settings(database_url="postgresql+psycopg://u:p@pooler:5432/db")
    assert s.direct_url == s.database_url


def test_direct_url_is_used_when_set():
    s = Settings(
        database_url="postgresql+psycopg://u:p@pooler:6543/db",
        direct_database_url="postgresql+psycopg://u:p@direct:5432/db",
    )
    assert s.direct_url.endswith("direct:5432/db")


def test_event_dispatcher_listens_on_the_direct_url(monkeypatch):
    monkeypatch.setattr(
        event_dispatcher,
        "get_settings",
        lambda: Settings(
            database_url="postgresql+psycopg://u:p@pooler:6543/db",
            direct_database_url="postgresql+psycopg://u:p@direct:5432/db",
        ),
    )
    dsn = event_dispatcher._dsn()
    assert dsn.startswith("postgresql://") and "direct:5432" in dsn


def test_prepare_threshold_only_with_transaction_pooler_flag():
    assert "prepare_threshold" not in Settings().db_connect_args
    args = Settings(db_transaction_pooler=True).db_connect_args
    assert "prepare_threshold" in args and args["prepare_threshold"] is None
    assert Settings().db_connect_args["keepalives"] == 1


def test_pool_defaults_keep_sqlalchemy_sizes():
    s = Settings()
    assert (s.db_pool_size, s.db_max_overflow, s.db_pool_recycle) == (5, 10, 1800)


def test_live_probe_needs_no_database(monkeypatch):
    from app.api import health

    class Boom:
        def connect(self):
            raise AssertionError("live probe must not touch the database")

    monkeypatch.setattr(health, "engine", Boom())
    r = TestClient(app).get("/api/v1/health/live")
    assert r.status_code == 200 and r.json() == {"status": "ok"}
