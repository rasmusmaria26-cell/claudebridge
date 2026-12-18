from fastapi import APIRouter, Response, status
from sqlalchemy import text

from app.database.session import engine

router = APIRouter(tags=["health"])


@router.get("/health/live")
def live() -> dict:
    """Process liveness only (no database): for platform health checks that must not wake or
    depend on the database. `/health` remains the readiness probe."""
    return {"status": "ok"}


@router.get("/health")
def health(response: Response) -> dict:
    """Liveness plus a database connectivity probe."""
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        db = "ok"
    except Exception:
        db = "unavailable"
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {"status": "ok" if db == "ok" else "degraded", "database": db}
