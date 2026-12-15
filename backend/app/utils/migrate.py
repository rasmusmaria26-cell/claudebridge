"""Applies pending Alembic migrations, then returns. Run before the API starts (see the Dockerfile).

A PostgreSQL advisory lock serialises concurrent starts (several replicas, or a separate migrate
job), so DDL never races; the second starter waits, finds nothing to do, and continues. A failed
migration exits non-zero so the deploy fails visibly instead of serving code the schema can't back.

Set MIGRATE_ON_START=false to skip (for example when a separate job owns migrations).
"""

import logging
import os
import sys

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

from app.config import get_settings

log = logging.getLogger("claudebridge.migrate")
LOCK_KEY = 7_283_461_905  # arbitrary, fixed: one lock for "claudebridge schema migration"


def alembic_config(url: str | None = None) -> Config:
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    cfg = Config(os.path.join(root, "alembic.ini"))
    cfg.set_main_option("script_location", os.path.join(root, "migrations"))
    if url:
        cfg.set_main_option("sqlalchemy.url", url.replace("%", "%%"))
    return cfg


def migrate(url: str | None = None) -> None:
    url = url or get_settings().database_url
    engine = create_engine(url, isolation_level="AUTOCOMMIT")
    try:
        with engine.connect() as lock_conn:
            lock_conn.execute(text("SELECT pg_advisory_lock(:k)"), {"k": LOCK_KEY})
            try:
                command.upgrade(alembic_config(url), "head")
            finally:
                lock_conn.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": LOCK_KEY})
    finally:
        engine.dispose()


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    if os.environ.get("MIGRATE_ON_START", "true").strip().lower() in {"0", "false", "no", "off"}:
        log.info("MIGRATE_ON_START is off; skipping migrations")
        return 0
    try:
        migrate()
    except Exception:
        log.exception("database migration failed; not starting the API")
        return 1
    log.info("database schema is up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
