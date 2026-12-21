"""`claude-bridge-runner service|host|doctor ...`: run, inspect and maintain the background runner."""

import argparse
import getpass
import json
import shutil
import sys
import time
import tomllib
from collections.abc import Callable
from pathlib import Path

import httpx

from . import __version__, runlog, secrets_store
from .config import HOST_TOKEN_ENV, ConfigError, build_config, load_config
from .config import _resolve as resolve_path
from .service_base import ServiceError

DEFAULT_CONFIG = Path.home() / ".claudebridge-runner" / "runner.toml"


def make_service(state_dir: Path, **kw):
    if sys.platform == "win32":
        from .service_windows import WindowsService

        return WindowsService(state_dir, **kw)
    raise ServiceError(
        "Background service install is Windows-only for now (macOS launchd and Linux systemd are Phase 2). "
        "Run `claude-bridge-runner run` under your own supervisor meanwhile."
    )


def _raw(path: Path) -> dict:
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ConfigError(
            f"No runner config at {path}. Run `claude-bridge-runner setup` first."
        ) from None
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"{path} is not valid TOML: {exc}") from None


def _state_dir(config_path: Path) -> Path:
    raw = _raw(config_path)
    if "state_dir" not in raw:
        raise ConfigError(f"{config_path} has no state_dir")
    return resolve_path(raw["state_dir"])


def _fmt_age(ts: float | None) -> str:
    if not ts:
        return "never"
    s = max(0, int(time.time() - ts))
    return f"{s}s ago" if s < 120 else f"{s // 60}m ago"


def _tail(path: Path, n: int) -> list[str]:
    try:
        return path.read_text(encoding="utf-8", errors="replace").splitlines()[-n:]
    except OSError:
        return []


def cmd_service(args, out, factory: Callable, backend=None) -> int:
    config_path = Path(args.config).expanduser()
    state_dir = _state_dir(config_path)
    if args.action == "logs":
        path = runlog.log_path(state_dir)
        if not path.exists():
            out(f"No log yet at {path}")
            return 1
        for line in _tail(path, args.lines):
            out(line)
        if args.follow:
            pos = path.stat().st_size
            try:
                while True:
                    time.sleep(1)
                    if path.stat().st_size > pos:
                        with open(path, encoding="utf-8", errors="replace") as fh:
                            fh.seek(pos)
                            chunk = fh.read()
                            pos = fh.tell()
                        out(chunk.rstrip("\n"))
            except KeyboardInterrupt:
                pass
        return 0
    svc = factory(state_dir)
    if args.action == "install":
        # Validate first so a broken config fails here, not silently at the next logon.
        raw = _raw(config_path)
        build_config(raw, {HOST_TOKEN_ENV: "cbht_validate"})
        method = svc.install(sys.executable, config_path)
        out(
            f"Installed ({'Task Scheduler logon task' if method == 'task' else 'Startup folder launcher'})."
        )
        if raw.get("host_new_agents", "ask") == "ask":
            out(
                "host_new_agents = ask: new agents need `claude-bridge-runner host approve` (a service cannot prompt)."
            )
        if not args.no_start:
            out(svc.start())
    elif args.action == "uninstall":
        svc.uninstall()
        out(
            "Service removed. Config, logs and the stored token were kept (use `host forget` to delete the token)."
        )
        if args.purge:
            raw = _raw(config_path)
            try:
                secrets_store.delete_token(raw["server_url"], raw["host_name"], backend)
                out("Deleted the host token from the OS keyring.")
            except (secrets_store.SecretsError, KeyError) as exc:
                out(f"Could not delete the keyring entry: {exc}")
            for name in ("logs", "adopted_agents.json", "service.json"):
                p = state_dir / name
                if p.is_dir():
                    for f in p.glob("*"):
                        f.unlink(missing_ok=True)
                    p.rmdir()
                else:
                    p.unlink(missing_ok=True)
            out(
                "The host still exists on the server: revoke it in Settings > Host Runners if you are done with it."
            )
    elif args.action == "start":
        out(svc.start())
    elif args.action == "stop":
        out(svc.stop())
    elif args.action == "status":
        st = svc.status()
        out(f"installed: {st.installed}" + (f" ({st.method})" if st.method else ""))
        out(
            f"running:   {st.running}"
            + (f" (pid {st.pid}, updated {_fmt_age(st.updated_at)})" if st.running else "")
        )
        if st.scheduler_state:
            out(f"scheduler: {st.scheduler_state}")
        if st.detail:
            out(f"problem:   {st.detail}")
        out(
            "(running = the runner process is alive; the dashboard shows whether the host is online.)"
        )
        return 0 if st.installed else 1
    return 0


def _host_http(cfg, method: str, path: str) -> httpx.Response:
    return httpx.request(
        method,
        f"{cfg.server_url}/api/v1{path}",
        headers={"Authorization": f"Bearer {cfg.host_token}"},
        timeout=20,
    )


def cmd_host(args, out, backend=None) -> int:
    config_path = Path(args.config).expanduser()
    raw = _raw(config_path)
    if args.action == "forget":
        try:
            gone = secrets_store.delete_token(raw["server_url"], raw["host_name"], backend)
        except (secrets_store.SecretsError, KeyError) as exc:
            out(f"Error: {exc}")
            return 1
        out(
            "Deleted the host token from the OS keyring."
            if gone
            else "No stored token for this host."
        )
        return 0
    if args.action == "token":
        token = getpass.getpass("Paste the host token (hidden): ").strip()
        if not token.startswith("cbht_"):
            out("Error: that does not look like a host token (expected cbht_...)")
            return 1
        try:
            secrets_store.set_token(raw["server_url"], raw["host_name"], token, backend)
        except secrets_store.SecretsError as exc:
            out(f"Error: {exc}")
            return 1
        out("Stored in the OS keyring.")
        return 0
    # approve
    cfg = load_config(config_path, keyring_backend=backend)
    res = _host_http(cfg, "GET", "/runner/host/agents")
    if res.status_code != 200:
        out(f"Error: the server answered {res.status_code} (is the host token still valid?)")
        return 1
    agents = res.json()
    adopted_file = cfg.state_dir / "adopted_agents.json"
    try:
        approved = {str(x) for x in json.loads(adopted_file.read_text(encoding="utf-8"))}
    except (OSError, ValueError):
        approved = set()
    pending = [a for a in agents if str(a["id"]) not in approved]
    if args.list or not args.agents:
        if not pending:
            out("No agents waiting for approval.")
        for a in pending:
            out(f"{a['id']}  {a['name']}  (tool={a['executor']}, role={a['role']})")
        return 0
    wanted = set(args.agents)
    chosen = [a for a in pending if str(a["id"]) in wanted or a["name"] in wanted]
    missing = wanted - {str(a["id"]) for a in chosen} - {a["name"] for a in chosen}
    if missing:
        out(f"Not found among pending agents: {', '.join(sorted(missing))}")
        return 1
    approved |= {str(a["id"]) for a in chosen}
    adopted_file.parent.mkdir(parents=True, exist_ok=True)
    adopted_file.write_text(json.dumps(sorted(approved)), encoding="utf-8")
    out(
        "Approved: "
        + ", ".join(a["name"] for a in chosen)
        + ". The runner adopts them within about 15 seconds."
    )
    return 0


def cmd_doctor(args, out, factory: Callable, backend=None) -> int:
    config_path = Path(args.config).expanduser()
    bad = 0

    def line(level: str, text: str) -> None:
        nonlocal bad
        bad += level == "fail"
        out(f"[{level:4}] {text}")

    try:
        raw = _raw(config_path)
        cfg_nokey = build_config(raw, {HOST_TOKEN_ENV: "cbht_validate"})
        line("ok", f"config {config_path} loads")
    except ConfigError as exc:
        line("fail", str(exc))
        return 1
    try:
        cfg = load_config(config_path, keyring_backend=backend)
        line("ok", "host token found (value not shown)")
    except ConfigError as exc:
        cfg = None
        line("fail", str(exc))
    for kind in cfg_nokey.effective_allowed_executors():
        cmd = cfg_nokey.command_for(kind) or (kind,)
        found = Path(cmd[0]).exists() or shutil.which(cmd[0])
        line(
            "ok" if found else "fail",
            f"{kind}: {cmd[0]}" + ("" if found else " not found (re-run setup or fix the path)"),
        )
    for r in cfg_nokey.approved_roots:
        line("ok" if r.is_dir() else "fail", f"approved root {r}")
    for pid, p in cfg_nokey.projects.items():
        line("ok" if (p.path / ".git").exists() else "warn", f"project {pid} -> {p.path}")
    if cfg_nokey.host_new_agents == "ask":
        line(
            "warn", "host_new_agents = ask: a background service cannot prompt; use `host approve`"
        )
    try:
        r = httpx.get(f"{cfg_nokey.server_url}/api/v1/health", timeout=15)
        line(
            "ok" if r.status_code == 200 else "fail",
            f"server health {r.status_code} ({cfg_nokey.server_url})",
        )
    except httpx.HTTPError as exc:
        line(
            "fail",
            f"cannot reach {cfg_nokey.server_url}: {type(exc).__name__} (a free Render instance can take ~50 s to wake; retry)",
        )
    if cfg is not None:
        try:
            r = _host_http(cfg, "GET", "/runner/host/agents")
            line(
                "ok" if r.status_code == 200 else "fail",
                "host token accepted by the server"
                if r.status_code == 200
                else f"host token rejected ({r.status_code}): register a new host with `setup --rotate`",
            )
        except httpx.HTTPError:
            line("warn", "could not verify the host token (server unreachable)")
    try:
        st = factory(cfg_nokey.state_dir).status()
        line(
            "ok" if st.installed else "warn",
            "background service "
            + (
                f"installed ({st.method}), running={st.running}"
                if st.installed
                else "not installed"
            ),
        )
        if st.detail:
            line("fail", st.detail)
    except ServiceError as exc:
        line("warn", str(exc))
    last_err = [
        ln
        for ln in _tail(runlog.log_path(cfg_nokey.state_dir), 200)
        if " ERROR " in ln or " CRITICAL " in ln
    ]
    if last_err:
        line("warn", "last logged error: " + last_err[-1][:200])
    out(f"claude-bridge-runner {__version__}: {'problems found' if bad else 'all good'}")
    return 1 if bad else 0


def main(
    argv: list[str] | None = None,
    *,
    out: Callable = print,
    factory: Callable = make_service,
    backend=None,
) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    p = argparse.ArgumentParser(prog="claude-bridge-runner")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--config",
        default=str(DEFAULT_CONFIG),
        help="runner.toml (default ~/.claudebridge-runner/runner.toml)",
    )
    sub = p.add_subparsers(dest="cmd", required=True)
    sv = sub.add_parser("service", parents=[common])
    sv.add_argument("action", choices=["install", "uninstall", "start", "stop", "status", "logs"])
    sv.add_argument("--no-start", action="store_true")
    sv.add_argument(
        "--purge", action="store_true", help="uninstall: also delete the keyring token and logs"
    )
    sv.add_argument("-n", "--lines", type=int, default=50)
    sv.add_argument("-f", "--follow", action="store_true")
    ho = sub.add_parser("host", parents=[common])
    ho.add_argument("action", choices=["token", "forget", "approve"])
    ho.add_argument("agents", nargs="*", help="approve: agent ids or names")
    ho.add_argument("--list", action="store_true")
    sub.add_parser("doctor", parents=[common])
    args = p.parse_args(argv)
    try:
        if args.cmd == "service":
            return cmd_service(args, out, factory, backend)
        if args.cmd == "host":
            return cmd_host(args, out, backend)
        return cmd_doctor(args, out, factory, backend)
    except (ConfigError, ServiceError) as exc:
        out(f"Error: {exc}")
        return 1
