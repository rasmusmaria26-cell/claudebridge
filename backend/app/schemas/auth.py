import uuid

from pydantic import BaseModel, EmailStr, Field, field_validator

HERO_AVATAR_IDS: frozenset[str] = frozenset(
    {
        "hero:crimson-visor",
        "hero:star-shield",
        "hero:arachnid-pulse",
        "hero:thunder-helm",
        "hero:jade-warden",
        "hero:mystic-sigil",
        "hero:panther-claw",
        "hero:photon-core",
        "hero:scarlet-hex",
        "hero:quantum-ant",
        "hero:falcon-wing",
        "hero:solar-sentinel",
        "hero:frost-comet",
        "hero:shadow-ronin",
        "hero:volt-striker",
        "hero:nebula-nova",
        "hero:magma-forge",
        "hero:emerald-arrow",
        "hero:cobalt-magnet",
        "hero:aurora-prism",
        "hero:titan-armor",
        "hero:spectre-moon",
        "hero:plasma-phoenix",
        "hero:cyber-knight",
    }
)


class SignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)
    display_name: str = Field(min_length=1, max_length=120)
    invite_code: str | None = Field(default=None, max_length=200)
    workspace_invite_token: str | None = Field(default=None, max_length=256)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class RefreshRequest(BaseModel):
    refresh_token: str = Field(min_length=10, max_length=256)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=12, max_length=128)


class UpdateProfileRequest(BaseModel):
    avatar: str | None = Field(default=None, max_length=64)
    display_name: str | None = Field(default=None, min_length=1, max_length=120)

    @field_validator("avatar")
    @classmethod
    def _avatar(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            return None
        if v not in HERO_AVATAR_IDS:
            raise ValueError("Choose a valid built-in avatar preset or null for default")
        return v

    @field_validator("display_name")
    @classmethod
    def _display_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            raise ValueError("display_name cannot be blank")
        return v


class AuthConfig(BaseModel):
    signup_enabled: bool
    invite_code_required: bool


class TokenResponse(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"
    expires_in: int


class WorkspaceOut(BaseModel):
    id: uuid.UUID
    name: str
    role: str


class UserOut(BaseModel):
    id: uuid.UUID
    email: EmailStr
    display_name: str
    avatar: str | None = None


class SignupResponse(BaseModel):
    user: UserOut
    workspace: WorkspaceOut


class MeResponse(BaseModel):
    user: UserOut
    workspaces: list[WorkspaceOut]
    dashboard_url: str | None = None
