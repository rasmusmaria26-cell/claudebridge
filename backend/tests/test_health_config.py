from fastapi.testclient import TestClient

from app.config import Settings
from app.main import app


def test_settings_load_from_env(monkeypatch):
    monkeypatch.setenv("APP_ENV", "test")
    monkeypatch.setenv("CORS_ORIGINS", "http://a.test, http://b.test")
    s = Settings()
    assert s.app_env == "test"
    assert s.cors_origin_list == ["http://a.test", "http://b.test"]


def test_resolved_dashboard_url_rules():
    # Default local HTTP CORS origin does not override same-host deploys.
    assert Settings(cors_origins="http://localhost:5173").resolved_dashboard_url is None
    # Explicit DASHBOARD_URL normalizes to a safe origin.
    assert (
        Settings(dashboard_url="https://claudebridge.onrender.com/tasks?x=1").resolved_dashboard_url
        == "https://claudebridge.onrender.com"
    )
    assert Settings(dashboard_url="http://127.0.0.1:5173/").resolved_dashboard_url == "http://127.0.0.1:5173"
    # Unsafe explicit DASHBOARD_URL is rejected rather than falling back to CORS_ORIGINS.
    assert (
        Settings(dashboard_url="http://evil.example.com", cors_origins="https://app.example.com").resolved_dashboard_url
        is None
    )
    # Single HTTPS CORS origin acts as a safe automatic fallback when DASHBOARD_URL is unset.
    assert Settings(cors_origins="https://claudebridge.onrender.com/").resolved_dashboard_url == (
        "https://claudebridge.onrender.com"
    )
    # Ambiguous multiple HTTPS CORS origins require explicit DASHBOARD_URL.
    assert Settings(cors_origins="https://a.example.com,https://b.example.com").resolved_dashboard_url is None


def test_health_hits_real_postgres():
    r = TestClient(app).get("/api/v1/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "database": "ok"}
