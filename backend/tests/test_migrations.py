import os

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
