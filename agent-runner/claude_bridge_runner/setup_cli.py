"""`claude-bridge-runner setup`: one command to onboard a computer as a ClaudeBridge host.

Pairs through your browser (you approve on the dashboard; no password in the terminal), or with
`--login` logs in with YOUR account (password via getpass, used once, never stored) and registers the
host. The host token goes in the OS keyring (never printed, never an argument, never in a file). Then it
detects installed coding CLIs, maps matching local checkouts to projects, writes runner.toml into the state dir, and can
install the background service. Re-running is safe: see config_writer for what is preserved.
"""

import argparse
import getpass
import os
import re
import shutil
import socket
import subprocess
import sys
import tomllib
from collections.abc import Callable
from pathlib import Path

import httpx

from . import config_writer, executor_probe, pairing, secrets_store, winproc
from .config import DEFAULT_ALLOWED_TOOLS, EXECUTORS, ConfigError, build_config, within
from .config import _resolve as resolve_path
from .register_cli import RegisterError, _api, _check_server, _pick

DEFAULT_STATE_DIR = Path.home() / ".claudebridge-runner"
# Appended (not replacing) to the built-in denied list, only in files written by setup: a coding CLI
# must not be able to read the keyring entry the host token lives in.
EXTRA_DENIED = (
    "Bash(cmdkey *)",
    "Bash(powershell *)",
    "Bash(pwsh *)",
    "Bash(reg *)",
    "Bash(python *keyring*)",
)
AUTO, ASK, NEVER = "auto", "ask", "never"


class SetupError(Exception):
    pass


def norm_remote(url: str) -> str:
    """`git@github.com:o/r.git`, `https://github.com/o/r/` and `https://GitHub.com/o/r.git` all map to `github.com/o/r`."""
    u = url.strip().rstrip("/")
    m = re.match(r"^[\w.-]+@([^:/]+):(.+)$", u)  # scp-like ssh
    if m:
        u = f"{m.group(1)}/{m.group(2)}"
    else:
        u = re.sub(r"^[a-z+]+://", "", u, flags=re.I)
        u = re.sub(r"^[^@/]+@", "", u)
    u = re.sub(r"\.git$", "", u, flags=re.I)
    return u.lower()


def find_checkouts(roots: list[Path], run: Callable, depth: int = 2) -> dict[str, Path]:
    """normalized origin URL -> checkout path, scanning `depth` levels under each root."""
    found: dict[str, Path] = {}

    def walk(d: Path, level: int) -> None:
        try:
            entries = [e for e in d.iterdir() if e.is_dir()]
        except OSError:
            return
        for e in entries:
            if (e / ".git").exists():
                out = run(
                    ["git", "-C", str(e), "config", "--get", "remote.origin.url"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                    stdin=subprocess.DEVNULL,
                )
                if out.returncode == 0 and out.stdout.strip():
                    found.setdefault(norm_remote(out.stdout), e)
            elif level < depth and not e.name.startswith("."):
                walk(e, level + 1)

    for r in roots:
        walk(r, 1)
    return found


class IO:
    def __init__(self, input_fn=input, getpass_fn=getpass.getpass, out=print, yes=False):
        self.input, self.getpass, self.out, self.yes = input_fn, getpass_fn, out, yes

    def ask(self, prompt: str, default: str | None = None) -> str:
        if self.yes and default is not None:
            return default
        shown = f"{prompt} [{default}]: " if default is not None else f"{prompt}: "
        reply = self.input(shown).strip()
        return reply or (default or "")

    def confirm(self, prompt: str, default: bool = True) -> bool:
        if self.yes:
            return default
        reply = self.input(f"{prompt} [{'Y/n' if default else 'y/N'}]: ").strip().lower()
        return default if not reply else reply in ("y", "yes")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="claude-bridge-runner setup",
        description="Register this computer as a ClaudeBridge host runner and (optionally) start it at sign-in. "
        "By default you approve the computer in your browser; use --login to sign in here instead.",
    )
    p.add_argument("--server", default=os.environ.get("CLAUDEBRIDGE_URL"))
    p.add_argument(
        "--login",
        action="store_true",
        help="sign in with email and password in this terminal instead of approving in the browser",
    )
    p.add_argument("--email", default=os.environ.get("CLAUDEBRIDGE_EMAIL"), help="with --login")
    p.add_argument(
        "--workspace", help="with --login (browser pairing picks it on the approval page)"
    )
    p.add_argument("--host-name")
    p.add_argument(
        "--tools", help="comma list of claude,codex,agy to allow (default: all detected)"
    )
    p.add_argument(
        "--root", action="append", help="approved root; tasks may only run under it (repeatable)"
    )
    p.add_argument(
        "--project", action="append", metavar="NAME=PATH", help="map a server project to a checkout"
    )
    p.add_argument("--new-agents", choices=[AUTO, ASK, NEVER])
    p.add_argument("--service", dest="service", action="store_true", default=None)
    p.add_argument("--no-service", dest="service", action="store_false")
    p.add_argument("--yes", action="store_true", help="accept defaults without prompting")
    p.add_argument(
        "--state-dir", help=f"where runner.toml, logs and state live (default {DEFAULT_STATE_DIR})"
    )
    p.add_argument(
        "--token-file", help="store the token in this private file instead of the keyring (weaker)"
    )
    p.add_argument(
        "--paste-token", action="store_true", help="enter an existing cbht_ token (hidden prompt)"
    )
    p.add_argument(
        "--rotate",
        action="store_true",
        help="replace this host's token and revoke the old host (browser pairing: choose Replace on the approval page)",
    )
    return p


def _read_raw(path: Path) -> dict:
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except tomllib.TOMLDecodeError as exc:
        raise SetupError(f"{path} is not valid TOML: {exc}") from None


def run_setup(
    argv: list[str],
    *,
    io: IO | None = None,
    client: httpx.Client | None = None,
    backend=None,
    detect: Callable | None = None,
    git_run: Callable = winproc.run,
    service_factory: Callable | None = None,
    hostname: Callable[[], str] = socket.gethostname,
    pairing_opts: dict | None = None,
) -> int:
    args = build_parser().parse_args(argv)
    io = io or IO(yes=args.yes)
    io.yes = io.yes or args.yes
    try:
        return _setup(
            args,
            io,
            client,
            backend,
            detect or executor_probe.detect_kinds,
            git_run,
            service_factory,
            hostname,
            pairing_opts or {},
        )
    except (
        SetupError,
        pairing.PairingError,
        RegisterError,
        ConfigError,
        config_writer.ConfigWriteError,
        secrets_store.SecretsError,
    ) as exc:
        io.out(f"Error: {exc}")
        return 1


def _setup(
    args, io: IO, client, backend, detect, git_run, service_factory, hostname, pairing_opts
) -> int:
    state_dir = Path(args.state_dir).expanduser() if args.state_dir else DEFAULT_STATE_DIR
    config_path = state_dir / "runner.toml"
    existing_text = config_path.read_text(encoding="utf-8") if config_path.exists() else None
    existing = _read_raw(config_path)

    server = args.server or existing.get("server_url")
    if not server:
        raise SetupError(
            "Give the server with --server (for example https://claudebridge-backend-sg.onrender.com)"
        )
    server = _check_server(server)
    host_name = args.host_name or existing.get("host_name") or io.ask("Host name", hostname())
    use_file = bool(args.token_file)
    token_file = Path(args.token_file).expanduser() if use_file else None

    # Fail closed BEFORE registering anything, so a broken keyring cannot orphan a host.
    if not use_file:
        try:
            secrets_store.check_backend(backend)
        except secrets_store.SecretsError as exc:
            raise SetupError(
                f"{exc}. Nothing was registered. Fix the keyring, or re-run with --token-file <private path> "
                "(a weaker option: a file only you can read)."
            ) from None

    reuse = False
    if not (args.rotate or args.paste_token) and not use_file:
        reuse = secrets_store.get_token(server, host_name, backend) is not None

    own_client = client is None
    client = client or httpx.Client(base_url=server, timeout=30)
    try:
        user_token = workspace = None
        host_token = None
        if args.paste_token:
            host_token = io.getpass("Paste the host token (hidden): ").strip()
            if not host_token.startswith("cbht_"):
                raise SetupError("That does not look like a host token (expected cbht_...)")
        elif not args.login:
            if reuse:
                io.out(
                    f"Keeping the existing host token for '{host_name}' (use --rotate to replace it)."
                )
            else:
                result = pairing.pair(
                    client,
                    host_name=host_name,
                    rotate=args.rotate,
                    out=io.out,
                    client_name=hostname(),
                    **pairing_opts,
                )
                host_token = result.token
                del result
        else:
            email = args.email or io.ask("ClaudeBridge email")
            if not email:
                raise SetupError("An email is required (--email)")
            password = os.environ.get("CLAUDEBRIDGE_PASSWORD") or io.getpass("Password: ")
            login = _api(client, "POST", "/auth/login", json={"email": email, "password": password})
            user_token = login["access_token"]
            del password  # used once
            me = _api(client, "GET", "/auth/me", token=user_token)
            workspace = _pick(me["workspaces"], args.workspace, "workspace")
            if reuse:
                io.out(
                    f"Keeping the existing host token for '{host_name}' (use --rotate to replace it)."
                )
            else:
                if args.rotate:
                    # Revoke first: the server allows one active host per name, so registering
                    # before revoking is rejected with 409. A failure here aborts before any
                    # token or config is written (the old registration is left as it was).
                    try:
                        existing_hosts = _api(
                            client,
                            "GET",
                            "/hosts",
                            token=user_token,
                            params={"workspace_id": workspace["id"]},
                        )
                        for h in existing_hosts:
                            if h["name"] == host_name:
                                _api(client, "DELETE", f"/hosts/{h['id']}", token=user_token)
                                io.out(f"Revoked the previous host registration {h['id']}.")
                    except RegisterError as exc:
                        raise SetupError(
                            f"Could not revoke the existing host '{host_name}': {exc}. "
                            "Nothing was changed; re-run `setup --rotate`, or revoke it in the dashboard."
                        ) from None
                reg = _api(
                    client,
                    "POST",
                    "/hosts/register",
                    token=user_token,
                    json={"workspace_id": workspace["id"], "name": host_name},
                )
                host_token = reg["token"]

        if host_token:
            if use_file:
                secrets_store.write_token_file(token_file, host_token)
            else:
                secrets_store.set_token(server, host_name, host_token, backend)
            io.out(
                "Host token stored "
                + (f"in {token_file}." if use_file else "in the OS keyring (not shown).")
            )
        del host_token

        # ---- tools, roots, projects ------------------------------------------------------
        found = detect(tuple(sorted(EXECUTORS)))
        io.out(
            "Detected: "
            + (", ".join(f"{k} ({v})" for k, v in found.items() if v) or "no coding CLI found")
        )
        wanted = (
            [t.strip() for t in args.tools.split(",")]
            if args.tools
            else [k for k, v in found.items() if v]
        )
        if not args.tools and not io.yes:
            wanted = [
                t.strip()
                for t in io.ask("Allow which tools", ",".join(wanted)).split(",")
                if t.strip()
            ]
        bad = [t for t in wanted if t not in EXECUTORS]
        if bad:
            raise SetupError(
                f"unknown tool(s): {', '.join(bad)} (use {', '.join(sorted(EXECUTORS))})"
            )
        if not wanted:
            raise SetupError(
                "No coding CLI is allowed. Install claude, codex or agy, or pass --tools."
            )

        existing_roots = existing.get("approved_roots") or []
        default_root = (
            str(Path.home() / "projects")
            if (Path.home() / "projects").is_dir()
            else str(Path.cwd())
        )
        roots_in = (
            args.root
            or existing_roots
            or [io.ask("Approved root (tasks may only run under it)", default_root)]
        )
        roots = [resolve_path(r) for r in roots_in]
        for r in roots:
            if not r.is_dir():
                raise SetupError(f"approved root {r} does not exist")

        projects: list[dict] = []
        if user_token:
            server_projects = _api(
                client,
                "GET",
                "/projects",
                token=user_token,
                params={"workspace_id": workspace["id"]},
            )
            checkouts = find_checkouts(roots, git_run)
            explicit = dict(p.split("=", 1) for p in (args.project or []) if "=" in p)
            for proj in server_projects:
                path = None
                if proj["name"] in explicit:
                    path = resolve_path(explicit[proj["name"]])
                elif proj.get("repository_url"):
                    path = checkouts.get(norm_remote(proj["repository_url"]))
                    if path and not io.confirm(f"Map project '{proj['name']}' to {path}?"):
                        path = None
                if path is None:
                    continue
                if not any(within(path, r) for r in roots):
                    io.out(f"Skipped '{proj['name']}': {path} is outside the approved roots.")
                    continue
                projects.append({"id": proj["id"], "path": path.as_posix()})
        elif args.project:
            io.out(
                "--project needs `setup --login` (project names are looked up on the server); skipped."
            )

        mapped = bool(projects or existing.get("projects"))
        policy = args.new_agents or existing.get("host_new_agents") or (AUTO if mapped else ASK)
        io.out(
            f"New hosted agents: {policy}"
            + (" (approve with `claude-bridge-runner host approve`)" if policy == ASK else "")
        )

        # ---- write runner.toml -----------------------------------------------------------
        worktrees = roots[0] / ".claudebridge-worktrees"
        gh = shutil.which("gh")
        top: dict = {
            "server_url": server,
            "host_name": host_name,
            "allowed_executors": wanted,
            "approved_roots": [r.as_posix() for r in roots],
            "worktrees_dir": worktrees.as_posix(),
            "state_dir": state_dir.as_posix(),
            "host_new_agents": policy,
            "max_hosted_agents": 6,
            "max_parallel_jobs": 1,
            "extra_denied_tools": list(EXTRA_DENIED),
        }
        if gh:
            top["gh_command"] = [Path(gh).as_posix()]
        if use_file:
            top["token_file"] = token_file.as_posix()
        executors = {k: {"command": [Path(found[k]).as_posix()]} for k in wanted if found.get(k)}
        merged = config_writer.merge_config(
            existing_text, top=top, executors=executors, projects=projects
        )

        state_dir.mkdir(parents=True, exist_ok=True)
        if existing_text is not None:
            (state_dir / "runner.toml.bak").write_text(existing_text, encoding="utf-8")
        tmp = config_path.with_suffix(".toml.tmp")
        tmp.write_text(merged.text, encoding="utf-8")
        try:  # the new file must load, or we put the old one back
            build_config(tomllib.loads(merged.text), {"CLAUDEBRIDGE_HOST_TOKEN": "cbht_validate"})
        except ConfigError as exc:
            tmp.unlink(missing_ok=True)
            raise SetupError(
                f"the generated config is invalid ({exc}); nothing was changed"
            ) from None
        os.replace(tmp, config_path)
        io.out(f"Wrote {config_path}")
        for k in merged.kept:
            io.out(f"  kept your existing '{k}' (setup does not override values you set yourself)")
        for pid in merged.added_projects:
            io.out(f"  mapped project {pid}")
        if "claude" in wanted:
            io.out(
                "Note: the Claude lane denies cmdkey, powershell, pwsh, reg and python *keyring* so it cannot read the token."
            )
        if {"codex", "agy"} & set(wanted):
            io.out(
                "Note: Codex and agy use their own sandboxes; review what they are allowed to run (the token is in your OS keyring)."
            )
        io.out(
            f"Allowed tools: {', '.join(wanted)}. Default tool permissions: {len(DEFAULT_ALLOWED_TOOLS)} allowed patterns (see runner.example.toml)."
        )

        # ---- service ---------------------------------------------------------------------
        want_service = args.service
        if want_service is None:
            want_service = io.confirm(
                "Start automatically when you sign in to Windows?", sys.platform == "win32"
            )
        if want_service:
            if service_factory is None:
                from .service_cli import make_service

                service_factory = make_service
            svc = service_factory(state_dir)
            method = svc.install(sys.executable, config_path)
            io.out(
                f"Background service installed ({'Task Scheduler' if method == 'task' else 'Startup folder'}); starting it."
            )
            io.out(f"  {svc.start()}")
            if policy == ASK:
                io.out("New agents need approval: run `claude-bridge-runner host approve --list`.")
        io.out("Run `claude-bridge-runner doctor` any time to check this setup.")
        return 0
    finally:
        if own_client:
            client.close()


def main(argv: list[str] | None = None) -> int:
    return run_setup(list(sys.argv[1:] if argv is None else argv))
