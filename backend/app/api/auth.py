import secrets

from fastapi import APIRouter, Response, status

from app.api.deps import CurrentUser, DbSession
from app.config import get_settings
from app.schemas.auth import (
    AuthConfig,
    ChangePasswordRequest,
    LoginRequest,
    MeResponse,
    RefreshRequest,
    SignupRequest,
    SignupResponse,
    TokenResponse,
    UpdateProfileRequest,
    UserOut,
    WorkspaceOut,
)
from app.services import auth_service
from app.utils.errors import PermissionDenied

router = APIRouter(prefix="/auth", tags=["auth"])


def _tokens(pair: auth_service.TokenPair) -> TokenResponse:
    return TokenResponse(
        access_token=pair.access_token, refresh_token=pair.refresh_token, expires_in=pair.expires_in
    )


@router.get("/config", response_model=AuthConfig)
def auth_config() -> AuthConfig:
    """Public: lets the login screen show or hide sign-up."""
    s = get_settings()
    return AuthConfig(
        signup_enabled=s.signup_enabled, invite_code_required=bool(s.signup_invite_code)
    )


@router.post("/signup", response_model=SignupResponse, status_code=status.HTTP_201_CREATED)
def signup(body: SignupRequest, db: DbSession) -> SignupResponse:
    s = get_settings()
    if not s.signup_enabled:
        raise PermissionDenied("Sign-ups are disabled on this server", code="signup_disabled")
    if (
        not body.workspace_invite_token
        and s.signup_invite_code
        and not secrets.compare_digest(
            (body.invite_code or "").encode(), s.signup_invite_code.encode()
        )
    ):
        raise PermissionDenied("A valid invite code is required", code="invalid_invite_code")
    user, ws, role = auth_service.signup(
        db,
        email=body.email,
        password=body.password,
        display_name=body.display_name,
        workspace_invite_token=body.workspace_invite_token,
    )
    return SignupResponse(
        user=UserOut(id=user.id, email=user.email, display_name=user.display_name, avatar=user.avatar),
        workspace=WorkspaceOut(id=ws.id, name=ws.name, role=role.value),
    )


@router.post("/login", response_model=TokenResponse)
def login(body: LoginRequest, db: DbSession) -> TokenResponse:
    return _tokens(auth_service.login(db, email=body.email, password=body.password))


@router.post("/refresh", response_model=TokenResponse)
def refresh(body: RefreshRequest, db: DbSession) -> TokenResponse:
    return _tokens(auth_service.refresh(db, refresh_token=body.refresh_token))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(body: RefreshRequest, db: DbSession) -> Response:
    auth_service.logout(db, refresh_token=body.refresh_token)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/logout-all", status_code=status.HTTP_204_NO_CONTENT)
def logout_all(user: CurrentUser, db: DbSession) -> Response:
    """Signs this account out of every device: all refresh and access tokens stop working."""
    auth_service.logout_all(db, user)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/change-password", response_model=TokenResponse)
def change_password(body: ChangePasswordRequest, user: CurrentUser, db: DbSession) -> TokenResponse:
    """Changes the password, signs out every other device and returns fresh tokens for this one."""
    return _tokens(
        auth_service.change_password(
            db, user, current_password=body.current_password, new_password=body.new_password
        )
    )


@router.get("/me", response_model=MeResponse)
def me(user: CurrentUser, db: DbSession) -> MeResponse:
    memberships = auth_service.list_memberships(db, user.id)
    return MeResponse(
        user=UserOut(id=user.id, email=user.email, display_name=user.display_name, avatar=user.avatar),
        workspaces=[WorkspaceOut(id=w.id, name=w.name, role=r.value) for w, r in memberships],
        dashboard_url=get_settings().resolved_dashboard_url,
    )


@router.patch("/profile", response_model=UserOut)
def update_profile(body: UpdateProfileRequest, user: CurrentUser, db: DbSession) -> UserOut:
    """Updates the signed-in user's profile avatar preset and/or display name."""
    updated = auth_service.update_profile(
        db,
        user,
        avatar=body.avatar,
        update_avatar="avatar" in body.model_fields_set,
        display_name=body.display_name,
    )
    return UserOut(
        id=updated.id,
        email=updated.email,
        display_name=updated.display_name,
        avatar=updated.avatar,
    )
