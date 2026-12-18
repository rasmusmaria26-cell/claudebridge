from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.config import get_settings

_settings = get_settings()
# pool_pre_ping stays on: the very next request after a dropped connection must still succeed
# (tests/test_security.py), and after co-locating the API and database it costs about 1 ms.
engine = create_engine(
    _settings.database_url,
    pool_pre_ping=True,
    pool_size=_settings.db_pool_size,
    max_overflow=_settings.db_max_overflow,
    pool_recycle=_settings.db_pool_recycle,
    connect_args=_settings.db_connect_args,
)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)
