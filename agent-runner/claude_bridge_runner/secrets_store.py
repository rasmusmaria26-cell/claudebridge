"""Where the host token lives. The only module that reads or writes it.

Resolution order (see `resolve_host_token`): CLAUDEBRIDGE_HOST_TOKEN in the environment, then the OS
keyring, then an explicit `token_file`. There is no silent plaintext fallback: if the keyring is
unusable the runner stops with a message, and a file is used only when the config asks for it.

The token is never put into `os.environ` (so `child_env()` has nothing to strip) and never into an
argument list.
"""

import getpass
import os
import re
import stat
import sys
from collections.abc import Callable
from pathlib import Path

from . import winproc

SERVICE = "claudebridge-runner"
_PROBE_ACCOUNT = "__probe__"
_ACL_ALLOWED_SYSTEM = {"nt authority\\system", "builtin\\administrators"}


class SecretsError(Exception):
    pass


class KeyringUnavailable(SecretsError):
    """The `keyring` package is not installed (env-var-only mode still works)."""


def account(server_url: str, host_name: str) -> str:
    """Keyring username. Includes the origin so two servers never collide on one machine."""
    return f"{server_url.rstrip('/').lower()}|{host_name}"


def _backend(backend=None):
    if backend is not None:
        return backend
    try:
        import keyring
    except ImportError:
        raise KeyringUnavailable("the 'keyring' package is not installed") from None
    return keyring


def _wrap(exc: Exception) -> SecretsError:
    return SecretsError(f"the OS keyring is not usable ({type(exc).__name__}: {exc})")


def check_backend(backend=None) -> None:
    """Raises SecretsError when the keyring cannot be used. Reads a sentinel; writes nothing."""
    kr = _backend(backend)
    try:
        kr.get_password(SERVICE, _PROBE_ACCOUNT)
    except Exception as exc:
        raise _wrap(exc) from None


def get_token(server_url: str, host_name: str, backend=None) -> str | None:
    kr = _backend(backend)
    try:
        value = kr.get_password(SERVICE, account(server_url, host_name))
    except Exception as exc:
        raise _wrap(exc) from None
    return value.strip() if value and value.strip() else None


def set_token(server_url: str, host_name: str, token: str, backend=None) -> None:
    kr = _backend(backend)
    try:
        kr.set_password(SERVICE, account(server_url, host_name), token)
    except Exception as exc:
        raise _wrap(exc) from None


def delete_token(server_url: str, host_name: str, backend=None) -> bool:
    """True if an entry existed and was removed."""
    kr = _backend(backend)
    try:
        if kr.get_password(SERVICE, account(server_url, host_name)) is None:
            return False
        kr.delete_password(SERVICE, account(server_url, host_name))
        return True
    except Exception as exc:
        raise _wrap(exc) from None


# ---- explicit token file (the weaker, opt-in option) ----------------------------------------


def _inside_git_tree(path: Path) -> bool:
    return any((p / ".git").exists() for p in path.resolve().parents)


def _acl_principals(path: Path, run: Callable) -> list[str]:
    out = run(["icacls", str(path)], capture_output=True, text=True, timeout=15, check=False)
    text = (out.stdout or "").replace(str(path), "", 1)
    found = []
    for line in text.splitlines():
        m = re.match(r"^\s*(.+?):\(", line)
        if m:
            found.append(m.group(1).strip())
    return found


def check_token_file(
    path: Path,
    *,
    platform: str | None = None,
    user: str | None = None,
    run: Callable = winproc.run,
) -> None:
    """Refuses a token file others can read, or one inside a git work tree."""
    platform = platform or sys.platform
    if not path.is_file():
        raise SecretsError(f"token_file {path} does not exist")
    if _inside_git_tree(path):
        raise SecretsError(
            f"token_file {path} is inside a git work tree; move it out of the repository"
        )
    if platform == "win32":
        me = (user or getpass.getuser()).lower()
        for who in _acl_principals(path, run):
            w = who.lower()
            if w == me or w.endswith("\\" + me) or w in _ACL_ALLOWED_SYSTEM:
                continue
            raise SecretsError(
                f"token_file {path} is accessible to {who}; restrict it to your user"
            )
    elif os.stat(path).st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise SecretsError(f"token_file {path} must not be readable by group or others (chmod 600)")


def read_token_file(path: Path, **kw) -> str:
    check_token_file(path, **kw)
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        raise SecretsError(f"token_file {path} is empty")
    return token


def write_token_file(path: Path, token: str, *, run: Callable = winproc.run) -> None:
    """Creates the file private to the current user (0600 / icacls) before writing the token."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        path.touch(exist_ok=True)
        run(
            ["icacls", str(path), "/inheritance:r", "/grant:r", f"{getpass.getuser()}:F"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        path.write_text(token + "\n", encoding="utf-8")
    else:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(token + "\n")


def resolve_host_token(
    raw: dict,
    env: dict[str, str],
    *,
    token_env: str,
    backend=None,
    base_dir: Path | None = None,
) -> str | None:
    """The host token from env, else token_file, else the keyring; None when there is none.

    Only a host config (one with `host_name`) looks past the environment: legacy single-agent configs
    keep their env-only behaviour. Raises SecretsError when the chosen store is unusable (fail closed).
    """
    env_value = env.get(token_env, "").strip()
    if env_value:
        return env_value
    if not raw.get("host_name"):
        return None
    if raw.get("token_file"):
        p = Path(str(raw["token_file"])).expanduser()
        if not p.is_absolute() and base_dir is not None:
            p = base_dir / p
        return read_token_file(p)
    if not raw.get("server_url"):
        return None
    try:
        return get_token(str(raw["server_url"]), str(raw["host_name"]), backend)
    except KeyringUnavailable:
        return None  # package absent: behave as before (env-only), the caller's error explains
