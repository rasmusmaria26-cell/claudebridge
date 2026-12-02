import secrets

from fastapi import APIRouter, Header
from fastapi.responses import PlainTextResponse

from app.config import get_settings
from app.middleware.security import metrics
from app.utils.errors import AuthenticationError, NotFoundError

router = APIRouter(tags=["health"])


@router.get("/metrics", response_class=PlainTextResponse, include_in_schema=False)
def prometheus_metrics(authorization: str = Header(default="")) -> str:
    """Prometheus text metrics. Off (404) unless METRICS_TOKEN is configured; always token-protected."""
    expected = get_settings().metrics_token
    if not expected:
        raise NotFoundError("Not found")
    supplied = authorization[7:] if authorization.lower().startswith("bearer ") else ""
    if not secrets.compare_digest(supplied.encode(), expected.encode()):
        raise AuthenticationError("Invalid metrics token")
    return metrics.render()
