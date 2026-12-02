from fastapi.testclient import TestClient

from app.config import Settings
from app.main import app


def test_settings_load_from_env(monkeypatch):
    monkeypatch.setenv("APP_ENV", "test")
    monkeypatch.setenv("CORS_ORIGINS", "http://a.test, http://b.test")
    s = Settings()
    assert s.app_env == "test"
    assert s.cors_origin_list == ["http://a.test", "http://b.test"]


def test_health_hits_real_postgres():
    r = TestClient(app).get("/api/v1/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "database": "ok"}
