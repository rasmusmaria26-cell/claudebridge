"""Password hashing, JWT access tokens and opaque token helpers."""

import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError

from app.config import get_settings

_hasher = PasswordHasher()
# Used to equalise timing when the account does not exist.
_DUMMY_HASH = _hasher.hash("dummy-password-for-timing")

JWT_ALGORITHM = "HS256"
ACCESS_TOKEN_TYPE = "access"
JWT_ISSUER = "claudebridge"


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password: str, password_hash: str | None) -> bool:
    try:
        return _hasher.verify(password_hash or _DUMMY_HASH, password) and password_hash is not None
    except (VerificationError, InvalidHashError):
        return False


@dataclass(frozen=True)
class AccessClaims:
    user_id: uuid.UUID
    version: (
        int  # the user's token_version when issued; a missing claim means 0 (pre-revocation tokens)
    )


def create_access_token(user_id: uuid.UUID, token_version: int = 0) -> tuple[str, int]:
    """Returns (token, expires_in_seconds)."""
    settings = get_settings()
    now = datetime.now(UTC)
    ttl = timedelta(minutes=settings.access_token_ttl_minutes)
    payload = {
        "sub": str(user_id),
        "ver": int(token_version),
        "type": ACCESS_TOKEN_TYPE,
        "iss": JWT_ISSUER,
        "jti": uuid.uuid4().hex,
        "iat": now,
        "exp": now + ttl,
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=JWT_ALGORITHM), int(
        ttl.total_seconds()
    )


def decode_access_token(token: str) -> uuid.UUID | None:
    """Returns the user id, or None for any invalid/expired/wrong-type token.

    Does not check revocation; callers that authenticate requests use `decode_access_claims` and
    compare `version` with the stored `users.token_version`.
    """
    claims = decode_access_claims(token)
    return claims.user_id if claims else None


def decode_access_claims(token: str) -> AccessClaims | None:
    try:
        payload = jwt.decode(
            token,
            get_settings().jwt_secret,
            algorithms=[JWT_ALGORITHM],
            issuer=JWT_ISSUER,
            options={"require": ["exp", "iat", "sub", "type", "iss"]},
        )
        if payload.get("type") != ACCESS_TOKEN_TYPE:
            return None
        ver = payload.get("ver", 0)
        if isinstance(ver, bool) or not isinstance(ver, int):
            return None
        return AccessClaims(uuid.UUID(payload["sub"]), ver)
    except (jwt.PyJWTError, ValueError):
        return None


def generate_opaque_token(prefix: str) -> str:
    return f"{prefix}_{secrets.token_urlsafe(32)}"


def hash_token(token: str) -> str:
    """SHA-256 is appropriate here: tokens are 256-bit random, so no slow KDF is needed."""
    return hashlib.sha256(token.encode()).hexdigest()
