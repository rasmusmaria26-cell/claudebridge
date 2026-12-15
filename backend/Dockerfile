# ClaudeBridge API (FastAPI + MCP). Production image: non-root, no tests, no build tools at runtime.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app ./app
COPY migrations ./migrations
COPY alembic.ini .

RUN useradd --system --uid 10001 --no-create-home app && chown -R app /app
USER app

EXPOSE 8000

# Liveness + database connectivity (the endpoint returns 503 when Postgres is unreachable).
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=4)" || exit 1

# WEB_CONCURRENCY sets the worker count. Everything cross-process (events, workflows, claims) goes
# through PostgreSQL, so workers and replicas are safe.
# Migrations run first (idempotent, serialised by an advisory lock; MIGRATE_ON_START=false skips them),
# so a deploy can never serve code whose tables are missing.
CMD ["sh", "-c", "python -m app.utils.migrate && exec uvicorn app.main:app --host 0.0.0.0 --port 8000"]
