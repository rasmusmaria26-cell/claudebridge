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
