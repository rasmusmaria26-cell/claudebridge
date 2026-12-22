"""Browser device-code pairing: obtain a host token without typing a password in a terminal.

The runner asks the server to start a pairing, opens the dashboard approval page in the browser and polls
until the signed-in user approves. When approved, the dashboard sends the browser to
http://127.0.0.1:<port>/approved#bind=<token>; a tiny local page (the fragment never goes over HTTP)
POSTs that value back to this process, which hands it to the token exchange. A pairing started by someone
else's machine can therefore never be completed by approving its link. The bind value and the host token
live in memory only: never logged, never written to disk.
"""

import hmac
import json
import secrets
import socket
import sys
import threading
import time
import webbrowser
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import httpx

from . import __version__

PAIR_TIMEOUT = 600.0  # overall, matches the server-side expiry
SLOW_DOWN_STEP = 5.0
START_RETRY_WINDOW = 90.0  # a cold-started server can take ~50 s
MAX_BIND_BODY = 512
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")

ERROR_MESSAGES = {
    "access_denied": "The pairing was denied in the browser. Nothing was registered.",
    "expired_token": "The pairing code expired before it was approved. Run setup again.",
    "invalid_bind": "The browser could not prove it is on this computer (the local handshake failed). Run setup again and approve in a browser on this machine.",
    "name_taken": "A host with this name already exists. Run setup again and choose Replace on the approval page (or pass --rotate), or use another --host-name.",
    "dashboard_unconfigured": "The server has no dashboard URL configured (DASHBOARD_URL), so browser pairing is unavailable. Use `setup --login` instead.",
}


class PairingError(Exception):
    pass


@dataclass
class PairStart:
    device_secret: str = field(repr=False)
    user_code: str
    verification_uri_complete: str
    expires_in: int = 600
    interval: float = 3.0


@dataclass
class PairResult:
    host: dict
    token: str = field(repr=False)


# ---- loopback listener ------------------------------------------------------------------------


_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ClaudeBridge runner</title></head>
<body><p id="m">Finishing pairing...</p>
<script nonce="{nonce}">
(function () {{
  var m = document.getElementById("m");
  var bind = new URLSearchParams(location.hash.slice(1)).get("bind");
  history.replaceState(null, "", location.pathname);
  if (!bind) {{ m.textContent = "Nothing to pair: open this page from the approval screen."; return; }}
  fetch("/bind", {{
    method: "POST",
    headers: {{"Content-Type": "application/json"}},
    body: JSON.stringify({{bind: bind, csrf: "{csrf}"}}),
    referrerPolicy: "no-referrer"
  }}).then(function (r) {{
    m.textContent = r.ok ? "Paired. You can close this tab." : "Pairing failed. Return to the terminal and run setup again.";
  }}, function () {{ m.textContent = "Pairing failed. Return to the terminal and run setup again."; }});
}})();
</script></body></html>
"""


class _Handler(BaseHTTPRequestHandler):
    server_version = "runner"
    sys_version = ""
    timeout = 10

    def log_message(self, *args) -> None:  # never log anything (paths, bind values)
        pass

    def _send(self, status: int, body: bytes = b"", extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self) -> bool:  # DNS-rebinding guard
        return self.headers.get("Host") == f"127.0.0.1:{self.server.listener.port}"

    def do_GET(self) -> None:
        ln: LoopbackListener = self.server.listener
        if urlsplit(self.path).path != "/approved" or not self._host_ok():
            return self._send(404)
        page = _PAGE.format(nonce=ln.nonce, csrf=ln.csrf).encode()
        self._send(
            200,
            page,
            {
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": f"default-src 'none'; script-src 'nonce-{ln.nonce}'; connect-src 'self'",
            },
        )

    def do_POST(self) -> None:
        ln: LoopbackListener = self.server.listener
        if self.path != "/bind" or not self._host_ok():
            return self._send(404)
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self._send(404)
        if ctype != "application/json" or not 0 < length <= MAX_BIND_BODY:
            return self._send(404)
        try:
            body = json.loads(self.rfile.read(length))
            bind, csrf = body["bind"], body["csrf"]
        except (ValueError, KeyError, TypeError):
            return self._send(404)
        if not (isinstance(bind, str) and bind and isinstance(csrf, str)):
            return self._send(404)
        if not hmac.compare_digest(csrf.encode(), ln.csrf.encode()):
            return self._send(404)
        if not ln._accept(bind):
            return self._send(409)
        self._send(204)


class LoopbackListener:
    """Binds 127.0.0.1 on a random port and accepts exactly one successful /bind."""

    def __init__(self) -> None:
        self.nonce = secrets.token_urlsafe(18)
        self.csrf = secrets.token_urlsafe(32)
        self._bind: str | None = None
        self._lock = threading.Lock()
        self._got = threading.Event()
        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._httpd.daemon_threads = True
        self._httpd.listener = self
        self.port: int = self._httpd.server_address[1]
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def _accept(self, bind: str) -> bool:
        with self._lock:
            if self._bind is not None:
                return False
            self._bind = bind
        self._got.set()
        return True

    @property
    def bind(self) -> str | None:
        return self._bind

    def wait(self, seconds: float) -> None:
        """Sleep up to `seconds`, waking early when the bind value arrives."""
        if self._got.wait(seconds):
            self._got.clear()  # wake once; later waits must really sleep, not spin

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._bind = None


# ---- server API -------------------------------------------------------------------------------


def check_verification_uri(url: str) -> str:
    """https, or http only for localhost; no credentials. The runner opens nothing else."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        raise PairingError("The server sent an invalid approval URL; not opening it.") from None
    ok_scheme = parts.scheme == "https" or (parts.scheme == "http" and host in LOCAL_HOSTS)
    if not (ok_scheme and host) or parts.username or parts.password:
        raise PairingError(
            "The server sent an approval URL that is not https (or has credentials); not opening it."
        )
    return url


def _error_code(res: httpx.Response) -> tuple[str | None, str]:
    try:
        err = res.json()["error"]
        return err.get("code"), str(err.get("message", ""))[:200]
    except (ValueError, KeyError, TypeError, AttributeError):
        return None, res.text[:200]


def _fail(res: httpx.Response) -> PairingError:
    code, message = _error_code(res)
    return PairingError(
        ERROR_MESSAGES.get(code) or f"Pairing failed ({res.status_code}): {message}"
    )


def _os_name() -> str:
    return {"win32": "windows", "darwin": "macos"}.get(sys.platform, "linux")


def start_pairing(
    client: httpx.Client,
    *,
    loopback_port: int | None = None,
    host_name: str | None = None,
    client_name: str | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> PairStart:
    body: dict = {
        "client_name": (client_name or socket.gethostname())[:64],
        "os": _os_name(),
        "runner_version": __version__[:32],
    }
    if loopback_port:
        body["loopback_port"] = loopback_port
    if host_name:
        body["host_name"] = host_name[:120]
    deadline = clock() + START_RETRY_WINDOW
    while True:
        try:
            res = client.post("/api/v1/hosts/pair/start", json=body)
        except httpx.TransportError:
            res = None  # transient (cold start, timeout): retry until the window closes
        if res is not None:
            if res.status_code == 201:
                d = res.json()
                return PairStart(
                    d["device_secret"],
                    d["user_code"],
                    d["verification_uri_complete"],
                    d.get("expires_in", 600),
                    float(d.get("interval", 3)),
                )
            if res.status_code not in (502, 503, 504) or _error_code(res)[0]:
                raise _fail(res)
        if clock() >= deadline:
            raise PairingError("Could not reach the server to start pairing. Try again shortly.")
        sleep(3)


def wait_for_grant(
    client: httpx.Client,
    start: PairStart,
    *,
    bind_source: Callable[[], str | None] = lambda: None,
    cancel: Callable[[], bool] = lambda: False,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    timeout: float = PAIR_TIMEOUT,
) -> PairResult:
    """Poll /hosts/pair/token until approved. 4xx (other than slow_down) is final; network errors retry."""
    deadline = clock() + timeout
    interval = start.interval
    while True:
        if cancel():
            raise PairingError("Pairing cancelled.")
        if clock() >= deadline:
            raise PairingError("Pairing timed out (10 minutes). Run setup again.")
        body = {"device_secret": start.device_secret}
        bind = bind_source()
        if bind:
            body["bind"] = bind
        wait = interval
        try:
            res = client.post("/api/v1/hosts/pair/token", json=body)
        except httpx.TransportError:
            res = None
        del body
        if res is not None:
            if res.status_code == 200:
                d = res.json()
                return PairResult(d["host"], d["token"])
            if res.status_code == 202:
                interval = float(res.json().get("interval", interval))
                wait = interval
            else:
                code, _ = _error_code(res)
                if code == "slow_down" or res.status_code == 429:
                    interval += SLOW_DOWN_STEP
                    try:
                        retry_after = float(res.headers.get("Retry-After", 0))
                    except ValueError:
                        retry_after = 0
                    wait = max(interval, retry_after)
                elif code == "invalid_bind" and not bind:
                    pass  # approved but the browser has not delivered the bind yet: keep waiting
                elif res.status_code in (500, 502, 503, 504):
                    pass  # transient
                else:
                    raise _fail(res)
        sleep(wait)


def pair(
    client: httpx.Client,
    *,
    host_name: str | None,
    rotate: bool = False,
    out: Callable[[str], None] = print,
    open_browser: Callable[[str], object] = webbrowser.open,
    sleep: Callable[[float], None] | None = None,
    clock: Callable[[], float] = time.monotonic,
    cancel: Callable[[], bool] = lambda: False,
    timeout: float = PAIR_TIMEOUT,
    client_name: str | None = None,
    use_loopback: bool = True,
) -> PairResult:
    listener = None
    if use_loopback:
        try:
            listener = LoopbackListener()
        except OSError:
            out("Could not open a local port; you will confirm with the code instead.")
    sleeper = sleep or (listener.wait if listener else time.sleep)
    try:
        start = start_pairing(
            client,
            loopback_port=listener.port if listener else None,
            host_name=host_name,
            client_name=client_name,
            sleep=sleep or time.sleep,
            clock=clock,
        )
        url = check_verification_uri(start.verification_uri_complete)
        out(f"Approve this computer in your browser. Your code is {start.user_code}.")
        out(f"If a browser does not open, go to: {url}")
        if rotate:
            out("To replace the existing host, choose Replace on the approval page.")
        try:
            open_browser(url)
        except Exception:  # a blocked popup must not stop the printed-URL path
            pass
        out("Waiting for approval (Ctrl+C to cancel)...")
        return wait_for_grant(
            client,
            start,
            bind_source=(lambda: listener.bind) if listener else (lambda: None),
            cancel=cancel,
            sleep=sleeper,
            clock=clock,
            timeout=timeout,
        )
    except KeyboardInterrupt:
        raise PairingError("Pairing cancelled.") from None
    finally:
        if listener:
            listener.close()
