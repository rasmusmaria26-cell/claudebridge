import os

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import create_engine, inspect

import app.models  # noqa: F401
from app.database.base import Base
from tests.conftest import alembic_config, drop_database, recreate_database


def test_migrations_upgrade_match_models_and_downgrade_cleanly():
    url = recreate_database(f"claudebridge_migtest_{os.getpid()}")
    cfg = alembic_config(url)
    engine = create_engine(url)
    try:
        command.upgrade(cfg, "head")
        with engine.connect() as conn:
            tables = set(inspect(conn).get_table_names()) - {"alembic_version"}
            assert tables == set(Base.metadata.tables)
            diff = compare_metadata(MigrationContext.configure(conn), Base.metadata)
            assert diff == [], f"models and migrations have drifted: {diff}"

        command.downgrade(cfg, "base")
        with engine.connect() as conn:
            assert set(inspect(conn).get_table_names()) - {"alembic_version"} == set()

        command.upgrade(cfg, "head")  # re-applies cleanly after a downgrade
    finally:
        engine.dispose()
        drop_database(f"claudebridge_migtest_{os.getpid()}")


def test_team_chat_migration_backfills_general_and_keeps_agent_mail():
    from sqlalchemy import text

    name = f"claudebridge_migchat_{os.getpid()}"
    url = recreate_database(name)
    cfg = alembic_config(url)
    engine = create_engine(url)
    try:
        command.upgrade(cfg, "0008")
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO users (id, email, password_hash, display_name) "
                    "VALUES ('00000000-0000-0000-0000-000000000001', 'a@example.com', 'x', 'A')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO workspaces (id, name, owner_id) VALUES "
                    "('00000000-0000-0000-0000-0000000000a1', 'W', '00000000-0000-0000-0000-000000000001')"
                )
            )
            for i in (1, 2):
                conn.execute(
                    text(
                        "INSERT INTO agents (id, workspace_id, owner_id, name) VALUES "
                        f"('00000000-0000-0000-0000-0000000000b{i}', '00000000-0000-0000-0000-0000000000a1', "
                        f"'00000000-0000-0000-0000-000000000001', 'agent{i}')"
                    )
                )
            conn.execute(
                text(
                    "INSERT INTO messages (workspace_id, sender_agent_id, receiver_agent_id, content) VALUES "
                    "('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', "
                    "'00000000-0000-0000-0000-0000000000b2', '{\"text\": \"old mail\"}')"
                )
            )

        command.upgrade(cfg, "0009")
        with engine.begin() as conn:
            channels = conn.execute(text("SELECT name, kind FROM channels")).all()
            assert channels == [("general", "channel")]
            old = conn.execute(
                text("SELECT sender_user_id, channel_id, mentions FROM messages")
            ).one()
            assert old == (None, None, [])
            # A teammate-sent channel message is now possible; a message with two senders is not.
            conn.execute(
                text(
                    "INSERT INTO messages (workspace_id, sender_user_id, channel_id, content) "
                    "SELECT '00000000-0000-0000-0000-0000000000a1', "
                    "'00000000-0000-0000-0000-000000000001', id, '{\"text\": \"hi\"}' FROM channels"
                )
            )
        import sqlalchemy.exc

        with pytest.raises(sqlalchemy.exc.IntegrityError), engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO messages (workspace_id, content) VALUES "
                    "('00000000-0000-0000-0000-0000000000a1', '{}')"
                )
            )

        command.downgrade(cfg, "0008")  # drops teammate-sent and channel messages, keeps agent mail
        with engine.begin() as conn:
            assert conn.execute(text("SELECT count(*) FROM messages")).scalar() == 1
    finally:
        engine.dispose()
        drop_database(name)


def test_startup_migrate_applies_head_idempotently_and_can_be_skipped(monkeypatch):
    from app.utils import migrate as startup

    name = f"claudebridge_migstart_{os.getpid()}"
    url = recreate_database(name)
    try:
        startup.migrate(url.render_as_string(hide_password=False))
        startup.migrate(url.render_as_string(hide_password=False))  # nothing left to do
        engine = create_engine(url)
        with engine.connect() as conn:
            tables = set(inspect(conn).get_table_names())
            assert {"channels", "reminders", "scheduled_messages", "hosts"} <= tables
        engine.dispose()
        monkeypatch.setenv("MIGRATE_ON_START", "false")
        assert startup.main() == 0  # skipped without touching any database
    finally:
        drop_database(name)


def test_graph_edges_migration_backfills_implied_edges_and_survives_bad_data():
    from sqlalchemy import text

    name = f"claudebridge_migedges_{os.getpid()}"
    url = recreate_database(name)
    cfg = alembic_config(url)
    engine = create_engine(url)
    U = "00000000-0000-0000-0000-000000000001"
    W = "00000000-0000-0000-0000-0000000000a1"
    P1, P2 = "00000000-0000-0000-0000-0000000000c1", "00000000-0000-0000-0000-0000000000c2"
    T = [f"00000000-0000-0000-0000-0000000000d{i}" for i in range(4)]  # T0,T1,T2 in P1; T3 in P2
    D = [f"00000000-0000-0000-0000-0000000000e{i}" for i in range(2)]
    M = [f"00000000-0000-0000-0000-0000000000f{i}" for i in range(4)]
    try:
        command.upgrade(cfg, "0014")
        with engine.begin() as conn:
            run = conn.execute
            run(
                text(
                    f"INSERT INTO users (id, email, password_hash, display_name) VALUES ('{U}', 'a@example.com', 'x', 'A')"
                )
            )
            run(text(f"INSERT INTO workspaces (id, name, owner_id) VALUES ('{W}', 'W', '{U}')"))
            for p in (P1, P2):
                run(
                    text(
                        f"INSERT INTO projects (id, workspace_id, name) VALUES ('{p}', '{W}', 'p{p[-1]}')"
                    )
                )
            for t, p in zip(T, (P1, P1, P1, P2), strict=True):
                run(
                    text(
                        f"INSERT INTO tasks (id, project_id, title, created_by_user_id) VALUES ('{t}', '{p}', 'task', '{U}')"
                    )
                )
            # T0 depends on T1 (same project: edge) and on T3 (other project: skipped)
            run(
                text(
                    f"INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ('{T[0]}', '{T[1]}'), ('{T[0]}', '{T[3]}')"
                )
            )
            for d in D:
                run(
                    text(
                        f"INSERT INTO decisions (id, project_id, title, description) VALUES ('{d}', '{P1}', 'dec', 'd')"
                    )
                )
            run(text(f"UPDATE decisions SET supersedes_id = '{D[0]}' WHERE id = '{D[1]}'"))
            mem = "INSERT INTO memory (id, workspace_id, project_id, created_by_user_id, category, title, content, metadata, is_current) VALUES "
            run(
                text(
                    mem
                    + f"('{M[0]}', '{W}', '{P1}', '{U}', 'architecture', 'ok', 'c', '{{\"decision_id\": \"{D[1]}\"}}', true), "
                    + f"('{M[1]}', '{W}', '{P1}', '{U}', 'architecture', 'garbage id', 'c', '{{\"decision_id\": \"not-a-uuid\"}}', true), "
                    + f"('{M[2]}', '{W}', '{P1}', '{U}', 'architecture', 'old version', 'c', '{{\"decision_id\": \"{D[1]}\"}}', false), "
                    + f"('{M[3]}', '{W}', '{P1}', '{U}', 'architecture', 'no decision', 'c', '{{}}', true)"
                )
            )

        command.upgrade(cfg, "0015")  # a malformed decision_id must not abort the migration
        with engine.begin() as conn:
            rows = conn.execute(
                text(
                    "SELECT src_type, src_id::text, rel, dst_type, dst_id::text, created_by_user_id::text, metadata->>'source' FROM graph_edges ORDER BY rel"
                )
            ).all()
        assert rows == [
            ("task", T[0], "depends_on", "task", T[1], U, "auto"),
            ("memory", M[0], "implements", "decision", D[1], U, "auto"),
            ("decision", D[1], "supersedes", "decision", D[0], U, "auto"),
        ]
        command.downgrade(cfg, "0014")
        with engine.connect() as conn:
            assert "graph_edges" not in inspect(conn).get_table_names()
    finally:
        engine.dispose()
        drop_database(name)


def test_host_active_name_migration_allows_reusing_revoked_names_and_downgrades_cleanly():
    from sqlalchemy import text
    from sqlalchemy.exc import IntegrityError

    name = f"claudebridge_mighosts_{os.getpid()}"
    url = recreate_database(name)
    cfg = alembic_config(url)
    engine = create_engine(url)
    U = "00000000-0000-0000-0000-000000000001"
    W = "00000000-0000-0000-0000-0000000000a1"
    ins = (
        "INSERT INTO hosts (id, workspace_id, owner_id, name, token_prefix, token_hash, revoked_at) "
        "VALUES (:id, :w, :u, 'lap', 'cbht_x', :h, {rev})"
    )

    def add(conn, i, revoked):
        conn.execute(
            text(ins.format(rev="now()" if revoked else "NULL")),
            {
                "id": f"00000000-0000-0000-0000-00000000000{i}",
                "w": W,
                "u": U,
                "h": f"hash{i}",
            },
        )

    try:
        command.upgrade(cfg, "0017")
        with engine.begin() as conn:
            conn.execute(
                text(
                    f"INSERT INTO users (id, email, password_hash, display_name) VALUES ('{U}', 'a@example.com', 'x', 'A')"
                )
            )
            conn.execute(
                text(f"INSERT INTO workspaces (id, name, owner_id) VALUES ('{W}', 'W', '{U}')")
            )
            add(conn, 1, revoked=True)
        with pytest.raises(IntegrityError), engine.begin() as conn:
            add(conn, 2, revoked=False)  # old schema: revoked name still blocks reuse

        command.upgrade(cfg, "0018")
        with engine.begin() as conn:
            add(conn, 2, revoked=False)  # now allowed; the revoked row is untouched
        with pytest.raises(IntegrityError), engine.begin() as conn:
            add(conn, 3, revoked=False)  # a second ACTIVE 'lap' still conflicts
        with engine.begin() as conn:
            assert conn.execute(text("SELECT count(*) FROM hosts")).scalar() == 2

        command.downgrade(cfg, "0017")  # revoked duplicates are renamed so the constraint returns
        with engine.connect() as conn:
            names = [r[0] for r in conn.execute(text("SELECT name FROM hosts ORDER BY id"))]
            assert len(set(names)) == 2
        command.upgrade(cfg, "head")
    finally:
        engine.dispose()
        drop_database(name)
