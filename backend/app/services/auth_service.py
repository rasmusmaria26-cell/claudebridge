import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import RefreshToken, User, Workspace, WorkspaceMember
from app.models.enums import ActorType, WorkspaceRole
from app.services import audit_service, channel_service, invite_service, throttle
from app.utils.errors import AppError, AuthenticationError, ConflictError
from app.utils.security import (
    create_access_token,
    generate_opaque_token,
    hash_password,
    hash_token,
    verify_password,
)


@dataclass
class TokenPair:
    access_token: str
    refresh_token: str
    expires_in: int


def _now() -> datetime:
    return datetime.now(UTC)


def _normalize_email(email: str) -> str:
    return email.strip().lower()


def _issue_tokens(db: Session, user: User, family_id: uuid.UUID | None = None) -> TokenPair:
    settings = get_settings()
    access, expires_in = create_access_token(user.id, user.token_version)
    refresh = generate_opaque_token("cbrt")
    db.add(
        RefreshToken(
            user_id=user.id,
            family_id=family_id or uuid.uuid4(),
            token_hash=hash_token(refresh),
            expires_at=_now() + timedelta(days=settings.refresh_token_ttl_days),
        )
    )
    return TokenPair(access, refresh, expires_in)


def signup(
    db: Session,
    *,
    email: str,
    password: str,
    display_name: str,
    workspace_invite_token: str | None = None,
) -> tuple[User, Workspace, WorkspaceRole]:
    """Creates a user, joining an invited workspace or provisioning a personal one."""
    email = _normalize_email(email)
    if db.scalar(select(User.id).where(User.email == email)):
        raise ConflictError("An account with this email already exists", code="email_taken")
    user = User(email=email, password_hash=hash_password(password), display_name=display_name)
    db.add(user)
    try:
        db.flush()
    except IntegrityError:  # lost a race with a concurrent signup
        db.rollback()
        raise ConflictError(
            "An account with this email already exists", code="email_taken"
        ) from None
    if workspace_invite_token:
        try:
            workspace, role, _ = invite_service.redeem_for_user(
                db, token=workspace_invite_token, user=user
            )
        except Exception:
            db.rollback()
            raise
    else:
        workspace = Workspace(name=f"{display_name}'s workspace", owner_id=user.id)
        db.add(workspace)
        db.flush()
        role = WorkspaceRole.OWNER
        db.add(WorkspaceMember(workspace_id=workspace.id, user_id=user.id, role=role))
        channel_service.ensure_general(db, workspace)
    audit_service.record(
        db,
        action="user.signup",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()
    return user, workspace, role


def login(db: Session, *, email: str, password: str) -> TokenPair:
    throttle.check_login_attempt(email)
    user = db.scalar(select(User).where(User.email == _normalize_email(email)))
    # verify_password does equal work whether or not the user exists (timing safety).
    ok = verify_password(password, user.password_hash if user else None)
    if not user or not ok:
        audit_service.record(
            db,
            action="auth.login_failed",
            actor_type=ActorType.SYSTEM,
            actor_id=user.id if user else None,
        )
        db.commit()
        raise AuthenticationError("Invalid email or password", code="invalid_credentials")
    tokens = _issue_tokens(db, user)
    audit_service.record(
        db,
        action="auth.login",
        actor_type=ActorType.USER,
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()
    return tokens


def refresh(db: Session, *, refresh_token: str) -> TokenPair:
    """Rotates a refresh token. Presenting an already-used token revokes its whole family."""
    row = db.scalar(
        select(RefreshToken)
        .where(RefreshToken.token_hash == hash_token(refresh_token))
        .with_for_update()
    )
    if row is None:
        raise AuthenticationError("Invalid refresh token", code="invalid_refresh_token")
    if row.revoked_at is not None:
        _revoke_family(db, row.family_id)
        audit_service.record(
            db,
            action="auth.refresh_reuse_detected",
            actor_type=ActorType.USER,
            actor_id=row.user_id,
            resource_type="user",
            resource_id=row.user_id,
        )
        db.commit()
        raise AuthenticationError("Invalid refresh token", code="invalid_refresh_token")
    if row.expires_at <= _now():
        raise AuthenticationError("Refresh token expired", code="invalid_refresh_token")
    user = db.get(User, row.user_id)
    row.revoked_at = _now()
    tokens = _issue_tokens(db, user, family_id=row.family_id)
    audit_service.record(
        db,
        action="auth.refresh",
        actor_type=ActorType.USER,
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()
    return tokens


def logout(db: Session, *, refresh_token: str) -> None:
    """Idempotent: unknown or already-revoked tokens are accepted silently."""
    row = db.scalar(
        select(RefreshToken).where(RefreshToken.token_hash == hash_token(refresh_token))
    )
    if row is not None:
        _revoke_family(db, row.family_id)
        audit_service.record(
            db,
            action="auth.logout",
            actor_type=ActorType.USER,
            actor_id=row.user_id,
            resource_type="user",
            resource_id=row.user_id,
        )
        db.commit()


def _revoke_all_sessions(db: Session, user: User) -> None:
    """Kills every session of a user: all refresh tokens, and (via token_version) all access tokens.

    The bump is a single atomic `token_version + 1` so concurrent calls never lose an increment.
    Caller commits.
    """
    db.execute(update(User).where(User.id == user.id).values(token_version=User.token_version + 1))
    db.execute(
        update(RefreshToken)
        .where(RefreshToken.user_id == user.id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=_now())
    )
    db.refresh(user)


def logout_all(db: Session, user: User) -> None:
    """Sign out everywhere: every device must sign in again."""
    _revoke_all_sessions(db, user)
    audit_service.record(
        db,
        action="auth.logout_all",
        actor_type=ActorType.USER,
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()


def change_password(
    db: Session, user: User, *, current_password: str, new_password: str
) -> TokenPair:
    """Verifies the current password, sets the new one and signs every other device out.

    The caller gets a fresh token pair so this device stays signed in. Wrong guesses count against
    the same per-account throttle as login.
    """
    throttle.check_login_attempt(user.email)
    if not verify_password(current_password, user.password_hash):
        audit_service.record(
            db,
            action="auth.change_password_failed",
            actor_type=ActorType.USER,
            actor_id=user.id,
            resource_type="user",
            resource_id=user.id,
        )
        db.commit()
        raise AuthenticationError("Current password is incorrect", code="invalid_credentials")
    if verify_password(new_password, user.password_hash):
        raise AppError("Choose a password different from the current one", code="password_reused")
    user.password_hash = hash_password(new_password)
    _revoke_all_sessions(db, user)
    tokens = _issue_tokens(db, user)
    audit_service.record(
        db,
        action="auth.password_changed",
        actor_type=ActorType.USER,
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()
    return tokens


def operator_reset_password(db: Session, email: str) -> str | None:
    """Operator-only (CLI): sets a random one-time password and signs the account out everywhere.

    Returns the new password, or None when the account does not exist. Never reachable over HTTP.
    """
    user = db.scalar(select(User).where(User.email == _normalize_email(email)))
    if user is None:
        return None
    password = secrets.token_urlsafe(18)
    user.password_hash = hash_password(password)
    _revoke_all_sessions(db, user)
    audit_service.record(
        db,
        action="auth.password_reset_by_operator",
        actor_type=ActorType.SYSTEM,
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()
    return password


def _revoke_family(db: Session, family_id: uuid.UUID) -> None:
    db.execute(
        update(RefreshToken)
        .where(RefreshToken.family_id == family_id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=_now())
    )


def get_user(db: Session, user_id: uuid.UUID) -> User | None:
    return db.get(User, user_id)


def update_profile(
    db: Session,
    user: User,
    *,
    avatar: str | None = None,
    update_avatar: bool = False,
    display_name: str | None = None,
) -> User:
    """Updates editable profile fields (currently preset avatar and/or display name)."""
    changed: list[str] = []
    if update_avatar and user.avatar != avatar:
        user.avatar = avatar
        changed.append("avatar")
    if display_name is not None and display_name != user.display_name:
        user.display_name = display_name
        changed.append("display_name")
    if changed:
        audit_service.record(
            db,
            action="auth.profile_updated",
            actor_type=ActorType.USER,
            actor_id=user.id,
            resource_type="user",
            resource_id=user.id,
            meta={"fields": changed},
        )
        db.commit()
        db.refresh(user)
    return user


def list_memberships(db: Session, user_id: uuid.UUID) -> list[tuple[Workspace, WorkspaceRole]]:
    rows = db.execute(
        select(Workspace, WorkspaceMember.role)
        .join(WorkspaceMember, WorkspaceMember.workspace_id == Workspace.id)
        .where(WorkspaceMember.user_id == user_id)
        .order_by(Workspace.created_at)
    ).all()
    return [(w, r) for w, r in rows]
