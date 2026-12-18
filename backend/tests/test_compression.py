from fastapi.testclient import TestClient

from app.main import app
from tests.helpers import make_world

API = "/api/v1"


def _big_list(client, w, n=30):
    for i in range(n):
        client.post(
            f"{API}/tasks",
            headers=w.agents["alpha"].headers,
            json={"project_id": w.project_id, "title": f"task number {i} " + "x" * 40},
        )


def test_large_json_is_gzipped_when_requested_and_keeps_security_headers():
    c = TestClient(app)
    w = make_world(c, agents=("alpha",))
    _big_list(c, w)
    params = {"workspace_id": w.workspace_id, "limit": 100}
    r = c.get(f"{API}/tasks", headers={**w.user_headers, "Accept-Encoding": "gzip"}, params=params)
    assert r.status_code == 200 and r.headers["content-encoding"] == "gzip"
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert len(r.json()["items"]) == 30  # transparently decoded by the client


def test_no_compression_without_accept_encoding_or_for_small_bodies():
    c = TestClient(app)
    w = make_world(c, agents=("alpha",))
    _big_list(c, w)
    params = {"workspace_id": w.workspace_id, "limit": 100}
    r = c.get(
        f"{API}/tasks", headers={**w.user_headers, "Accept-Encoding": "identity"}, params=params
    )
    assert "content-encoding" not in r.headers
    small = c.get(f"{API}/health/live", headers={"Accept-Encoding": "gzip"})
    assert "content-encoding" not in small.headers


def test_mcp_mount_is_never_compressed():
    c = TestClient(app)
    r = c.post("/mcp/", headers={"Accept-Encoding": "gzip"}, json={})
    assert "content-encoding" not in r.headers
