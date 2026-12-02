"""Starts a throwaway ClaudeBridge backend for browser tests.

Creates a fresh `<db>_e2e` database from the Alembic migrations, then serves the real app on
E2E_BACKEND_PORT (default 8011). Never touches the development database.
"""

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
os.chdir(BACKEND)

from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from sqlalchemy import create_engine, text  # noqa: E402
from sqlalchemy.engine import make_url  # noqa: E402

from app.config import Settings  # noqa: E402

base = make_url(Settings().database_url)
E2E_DB = f"{base.database}_e2e"
e2e_url = base.set(database=E2E_DB)

admin = create_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
with admin.connect() as conn:
    conn.execute(text(f'DROP DATABASE IF EXISTS "{E2E_DB}" WITH (FORCE)'))
    conn.execute(text(f'CREATE DATABASE "{E2E_DB}"'))
admin.dispose()

os.environ["DATABASE_URL"] = e2e_url.render_as_string(hide_password=False)
os.environ["APP_ENV"] = "test"  # no background sweepers; the app itself is the real one

cfg = Config(str(BACKEND / "alembic.ini"))
cfg.set_main_option("script_location", str(BACKEND / "migrations"))
cfg.set_main_option("sqlalchemy.url", os.environ["DATABASE_URL"].replace("%", "%%"))
command.upgrade(cfg, "head")

import uvicorn  # noqa: E402

port = int(os.environ.get("E2E_BACKEND_PORT", "8011"))
uvicorn.run("app.main:app", host="127.0.0.1", port=port, log_level="warning")
