"""Profile avatar preset persistence and propagation across members, directory, and chat."""

from tests.helpers import make_world

API = "/api/v1"


def test_update_profile_avatar_and_propagation(client):
    w = make_world(client, agents=("alpha",))
    me_before = client.get(f"{API}/auth/me", headers=w.headers).json()["user"]
    assert me_before["avatar"] is None

    bad = client.patch(
        f"{API}/auth/profile",
        json={"avatar": "hero:nonexistent-character"},
        headers=w.headers,
    )
    assert bad.status_code == 422

    res = client.patch(
        f"{API}/auth/profile",
        json={"avatar": "hero:crimson-visor"},
        headers=w.headers,
    )
    assert res.status_code == 200
    assert res.json()["avatar"] == "hero:crimson-visor"

    me_after = client.get(f"{API}/auth/me", headers=w.headers).json()["user"]
    assert me_after["avatar"] == "hero:crimson-visor"

    members = client.get(f"{API}/workspaces/{w.workspace_id}/members", headers=w.headers).json()
    owner_row = next(m for m in members if m["user_id"] == w.user_id)
    assert owner_row["avatar"] == "hero:crimson-visor"

    directory = client.get(
        f"{API}/channels/directory?workspace_id={w.workspace_id}", headers=w.headers
    ).json()
    dir_user = next(u for u in directory["users"] if u["id"] == w.user_id)
    assert dir_user["avatar"] == "hero:crimson-visor"

    ch = client.post(
        f"{API}/channels",
        json={"workspace_id": w.workspace_id, "name": "avatars-test", "kind": "channel"},
        headers=w.headers,
    ).json()
    msg = client.post(
        f"{API}/channels/{ch['id']}/messages",
        json={"text": "Hero avatar check"},
        headers=w.headers,
    ).json()
    assert msg["sender"]["kind"] == "user"
    assert msg["sender"]["avatar"] == "hero:crimson-visor"

    cleared = client.patch(
        f"{API}/auth/profile",
        json={"avatar": None},
        headers=w.headers,
    )
    assert cleared.status_code == 200
    assert cleared.json()["avatar"] is None
