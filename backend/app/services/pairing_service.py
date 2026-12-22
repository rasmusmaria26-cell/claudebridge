"""Browser device-code pairing for host runners (spec: 2026-12-22 zero-terminal onboarding, 4.x).

Only hashes are stored. The cbht_ host token is minted at exchange time and returned once.
"""

import hmac
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import Request
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import _safe_origin, get_settings
from app.models import Agent, Host, HostPairing, User
from app.models.enums import ActorType, WorkspaceRole
from app.services import access, audit_service, throttle
from app.services.host_service import HOST_TOKEN_PREFIX
from app.utils.errors import AppError, NotFoundError, RateLimitedError
from app.utils.security import generate_opaque_token, hash_token

EXPIRES_IN = 600
INTERVAL = 3
MAX_POLLS = 400  # 10 minutes at 3 s is 200; double that, then the pairing is dead
MAX_PENDING = 1000
RETENTION = timedelta(days=1)
# Crockford base32 without I, L, O, U and without the look-alikes 0 and 1: 30 symbols, 8 chars.
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ"
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")


class PairNotFound(NotFoundError):
    code = "pair_not_found"


class PairingError(AppError):
    status_code = 400


class SlowDown(RateLimitedError):
    code = "slow_down"


def _now() -> datetime:
    return datetime.now(UTC)


def normalize_code(raw: str) -> str:
    return re.sub(r"[\s-]", "", raw).upper()


def format_code(code: str) -> str:
    return f"{code[:4]}-{code[4:]}"


def _clean(value: str | None, limit: int) -> str | None:
    """Text only: control and bidi characters removed, length capped."""
    if value is None:
        return None
    cleaned = _CONTROL.sub("", value).strip()[:limit]
    return cleaned or None


def client_ip(request: Request) -> str:
    """Mirrors SecurityMiddleware: the right-most X-Forwarded-For hop, only behind a trusted proxy."""
    if get_settings().trust_proxy_headers:
        hops = [
            h.strip() for h in request.headers.get("x-forwarded-for", "").split(",") if h.strip()
        ]
        if hops:
            return hops[-1][:45]
    return (request.client.host if request.client else "unknown")[:45]


def verification_base() -> str:
    s = get_settings()
    base = s.resolved_dashboard_url
    if base is None and len(s.cors_origin_list) == 1:  # local dev: single configured SPA origin
        base = _safe_origin(s.cors_origin_list[0])
    if base is None:
        raise AppError(
            "The server has no public dashboard address. Set DASHBOARD_URL.",
            code="dashboard_unconfigured",
            status_code=503,
        )
    return base


def start(
    db: Session,
    *,
    ip: str,
    client_name: str | None,
    os_name: str | None,
    runner_version: str | None,
    loopback_port: int | None,
    host_name: str | None,
) -> tuple[str, str, str, str]:
    """Returns (device_secret, user_code, verification_uri, verification_uri_complete)."""
    throttle.check_pair_start(ip)
    base = verification_base()
    now = _now()
    pending = db.scalar(
        select(func.count())
        .select_from(HostPairing)
        .where(HostPairing.status == "pending", HostPairing.expires_at > now)
    )
    if pending is not None and pending >= MAX_PENDING:
        raise RateLimitedError(
            "Too many pairings are in progress. Try again shortly.", retry_after=30
        )

    secret = generate_opaque_token("cbps")
    for _ in range(5):
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(8))
        taken = db.scalar(
            select(HostPairing.id).where(
                HostPairing.user_code_hash == hash_token(code),
                HostPairing.status.in_(("pending", "approved")),
                HostPairing.expires_at > now,
            )
        )
        if taken is None:
            break
    else:  # pragma: no cover - 30^8 space
        raise RateLimitedError("Try again.", retry_after=1)
    db.add(
        HostPairing(
            device_secret_hash=hash_token(secret),
            user_code_hash=hash_token(code),
            client_info={
                "client_name": _clean(client_name, 64),
                "os": os_name,
                "runner_version": _clean(runner_version, 32),
            },
            loopback_port=loopback_port,
            requested_host_name=_clean(host_name, 120),
            start_ip=ip,
            expires_at=now + timedelta(seconds=EXPIRES_IN),
        )
    )
    db.commit()
    shown = format_code(code)
    return secret, shown, f"{base}/pair", f"{base}/pair?code={shown}"


def _active_by_code(db: Session, code: str, *, lock: bool = False) -> HostPairing | None:
    stmt = select(HostPairing).where(
        HostPairing.user_code_hash == hash_token(normalize_code(code)),
        HostPairing.status == "pending",
        HostPairing.expires_at > _now(),
    )
    if lock:
        stmt = stmt.with_for_update()
    return db.scalars(stmt).first()


def lookup(db: Session, user: User, code: str) -> tuple[HostPairing, list[Host]]:
    throttle.check_pair_user(user.id)
    row = _active_by_code(db, code)
    if row is None:
        throttle.check_pair_miss(user.id)
        raise PairNotFound("Pairing code not found or expired")
    hosts = list(
        db.scalars(
            select(Host)
            .where(Host.owner_id == user.id, Host.revoked_at.is_(None))
            .order_by(Host.created_at.desc())
            .limit(100)
        )
    )
    return row, hosts


def _name_in_use(
    db: Session, user: User, workspace_id: uuid.UUID, name: str, ignore: uuid.UUID | None
) -> bool:
    stmt = select(Host.id).where(
        Host.workspace_id == workspace_id,
        Host.owner_id == user.id,
        Host.name == name,
        Host.revoked_at.is_(None),
    )
    if ignore is not None:
        stmt = stmt.where(Host.id != ignore)
    return db.scalar(stmt) is not None


def approve(
    db: Session,
    user: User,
    *,
    user_code: str,
    workspace_id: uuid.UUID,
    host_name: str,
    replace_host_id: uuid.UUID | None,
) -> str | None:
    """Returns the bind token when the pairing registered a loopback port, else None."""
    throttle.check_pair_user(user.id)
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    name = _clean(host_name, 120)
    if not name:
        raise PairingError("Host name is required", code="validation_error", status_code=422)
    row = _active_by_code(db, user_code, lock=True)
    if row is None:
        throttle.check_pair_miss(user.id)
        raise PairNotFound("Pairing code not found or expired")
    if replace_host_id is not None:
        old = db.get(Host, replace_host_id)
        if (
            old is None
            or old.owner_id != user.id
            or old.workspace_id != workspace_id
            or old.revoked_at is not None
        ):
            raise NotFoundError("Host not found")
    if _name_in_use(db, user, workspace_id, name, replace_host_id):
        raise AppError(
            "A host with this name already exists for you here", code="name_taken", status_code=409
        )
    bind_token = generate_opaque_token("cbbind") if row.loopback_port else None
    row.status = "approved"
    row.approved_by_user_id = user.id
    row.workspace_id = workspace_id
    row.host_name = name
    row.replace_host_id = replace_host_id
    row.bind_hash = hash_token(bind_token) if bind_token else None
    row.approved_at = _now()
    audit_service.record(
        db,
        action="host.pair_approved",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace_id,
        resource_type="host_pairing",
        resource_id=row.id,
        meta={"name": name, "replace": replace_host_id is not None},
    )
    db.commit()
    return bind_token


def deny(db: Session, user: User, *, user_code: str) -> None:
    throttle.check_pair_user(user.id)
    row = _active_by_code(db, user_code, lock=True)
    if row is None:
        throttle.check_pair_miss(user.id)
        raise PairNotFound("Pairing code not found or expired")
    row.status = "denied"
    row.start_ip = None
    audit_service.record(
        db,
        action="host.pair_denied",
        actor_type=ActorType.USER,
        actor_id=user.id,
        resource_type="host_pairing",
        resource_id=row.id,
    )
    db.commit()


def exchange(
    db: Session, *, device_secret: str, bind: str | None
) -> tuple[str, Host | None, str | None]:
    """Polling endpoint. Returns ("pending", None, None) or ("ok", host, token); raises otherwise."""
    now = _now()
    row = db.scalars(
        select(HostPairing)
        .where(HostPairing.device_secret_hash == hash_token(device_secret))
        .with_for_update()
    ).first()
    if row is None or row.status in ("denied", "consumed"):
        raise PairingError("Pairing was denied or already used", code="access_denied")
    if row.expires_at <= now or row.poll_count >= MAX_POLLS:
        raise PairingError("Pairing expired. Start again.", code="expired_token")

    waiting_for_bind = row.status == "approved" and row.loopback_port and not bind
    if row.status == "pending" or waiting_for_bind:
        # slow_down is stored in the database, so it holds across replicas
        row.poll_count += 1
        previous, row.last_polled_at = row.last_polled_at, now
        db.commit()
        if previous is not None and (now - previous).total_seconds() < INTERVAL - 0.5:
            raise SlowDown("Polling too fast", retry_after=INTERVAL)
        return "pending", None, None

    # approved and (no loopback port, or a bind was presented)
    if row.bind_hash is not None and not hmac.compare_digest(row.bind_hash, hash_token(bind or "")):
        raise PairingError("Binding proof does not match this pairing", code="invalid_bind")

    consumed = db.execute(
        update(HostPairing)
        .where(
            HostPairing.id == row.id, HostPairing.status == "approved", HostPairing.expires_at > now
        )
        .values(status="consumed", consumed_at=now, start_ip=None)
        .returning(HostPairing.id)
    ).first()
    if consumed is None:
        db.rollback()
        raise PairingError("Pairing was denied or already used", code="access_denied")

    user = db.get(User, row.approved_by_user_id) if row.approved_by_user_id else None
    try:
        if user is None or row.workspace_id is None:
            raise PairingError("Approver no longer exists", code="access_denied")
        access.require_workspace_role(db, user, row.workspace_id, WorkspaceRole.MEMBER)
    except AppError as exc:
        db.rollback()
        if isinstance(exc, PairingError):
            raise
        raise PairingError("Approver no longer has access", code="access_denied") from None

    replaced: uuid.UUID | None = None
    if row.replace_host_id is not None:
        old = db.get(Host, row.replace_host_id)
        if old is not None and old.revoked_at is None and old.owner_id == user.id:
            old.revoked_at = now
            db.execute(update(Agent).where(Agent.host_id == old.id).values(host_id=None))
            replaced = old.id
    token = generate_opaque_token(HOST_TOKEN_PREFIX)
    host = Host(
        workspace_id=row.workspace_id,
        owner_id=user.id,
        name=row.host_name or "host",
        token_prefix=token[:12],
        token_hash=hash_token(token),
    )
    db.add(host)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise AppError(
            "A host with this name already exists for you here", code="name_taken", status_code=409
        ) from None
    row.host_id = host.id
    audit_service.record(
        db,
        action="host.registered",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=row.workspace_id,
        resource_type="host",
        resource_id=host.id,
        meta={
            "name": host.name,
            "via": "pairing",
            "replaced_host_id": str(replaced) if replaced else None,
        },
    )
    db.commit()
    return "ok", host, token


def sweep(db: Session) -> int:
    """Purges source IPs of expired pairings, then deletes rows a day after expiry/consumption."""
    now = _now()
    db.execute(
        update(HostPairing)
        .where(HostPairing.expires_at <= now, HostPairing.start_ip.is_not(None))
        .values(start_ip=None)
    )
    deleted = db.execute(
        delete(HostPairing).where(HostPairing.expires_at <= now - RETENTION)
    ).rowcount
    db.commit()
    return deleted or 0
