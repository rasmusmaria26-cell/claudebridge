import itertools
import json
import logging
import re
import time

import httpx
import pytest

from claude_bridge_runner import pairing
from claude_bridge_runner.pairing import PairingError, PairStart

START = PairStart("devsecret", "ABCD-EFGH", "https://d.example.com/pair?code=ABCD-EFGH", 600, 3)


def _client(handler):
    return httpx.Client(base_url="https://srv.example.com", transport=httpx.MockTransport(handler))


class Clock:
    def __init__(self):
        self.t = 0.0
        self.sleeps: list[float] = []

    def now(self):
        return self.t

    def sleep(self, s):
        self.sleeps.append(s)
        self.t += s


def _wait(client, clock, **kw):
    return pairing.wait_for_grant(client, START, sleep=clock.sleep, clock=clock.now, **kw)


def err(status, code, **headers):
    return httpx.Response(status, json={"error": {"code": code, "message": "m"}}, headers=headers)


def test_poll_sequence_pending_slow_down_then_approved():
    clock = Clock()
    replies = iter(
        [
            httpx.Response(202, json={"status": "pending", "interval": 3}),
            err(429, "slow_down", **{"Retry-After": "12"}),
            httpx.Response(200, json={"host": {"id": "h1"}, "token": "cbht_x"}),
        ]
    )
    res = _wait(_client(lambda r: next(replies)), clock)
    assert res.token == "cbht_x" and res.host == {"id": "h1"}
    assert clock.sleeps == [3, 12]  # slow_down: interval 3 -> 8, Retry-After 12 wins
    assert "cbht_x" not in repr(res)


def test_slow_down_adds_five_seconds_persistently():
    clock = Clock()
    replies = iter(
        [
            err(429, "slow_down"),
            err(429, "slow_down"),
            httpx.Response(200, json={"host": {}, "token": "t"}),
        ]
    )
    _wait(_client(lambda r: next(replies)), clock)
    assert clock.sleeps == [8, 13]


def test_transient_network_errors_and_5xx_are_retried_but_4xx_is_not():
    clock = Clock()
    seq = itertools.chain(
        [httpx.ConnectTimeout("cold"), httpx.Response(502), httpx.Response(503, text="x")],
        itertools.repeat(httpx.Response(200, json={"host": {}, "token": "t"})),
    )

    def handler(req):
        r = next(seq)
        if isinstance(r, Exception):
            raise r
        return r

    assert _wait(_client(handler), clock).token == "t"
    with pytest.raises(PairingError, match="denied"):
        _wait(_client(lambda r: err(400, "access_denied")), Clock())


def test_timeout_and_cancel():
    clock = Clock()
    pend = lambda r: httpx.Response(202, json={"status": "pending", "interval": 3})  # noqa: E731
    with pytest.raises(PairingError, match="timed out"):
        _wait(_client(pend), clock, timeout=10)
    polls = []
    with pytest.raises(PairingError, match="cancelled"):
        _wait(_client(pend), Clock(), cancel=lambda: polls.append(1) or len(polls) > 2)


@pytest.mark.parametrize(
    ("status", "code", "text"),
    [
        (400, "access_denied", "denied"),
        (400, "expired_token", "expired"),
        (400, "invalid_bind", "handshake"),
        (409, "name_taken", "already exists"),
    ],
)
def test_terminal_errors_have_clear_messages(status, code, text):
    with pytest.raises(PairingError, match=text):
        _wait(_client(lambda r: err(status, code)), Clock(), bind_source=lambda: "b")


def test_invalid_bind_before_the_bind_arrives_keeps_waiting():
    clock = Clock()
    binds = iter([None, None, "the-bind"])
    sent = []

    def handler(req):
        body = json.loads(req.content)
        sent.append(body.get("bind"))
        if "bind" not in body:
            return err(400, "invalid_bind")
        return httpx.Response(200, json={"host": {}, "token": "t"})

    _wait(_client(handler), clock, bind_source=lambda: next(binds))
    assert sent == [None, None, "the-bind"]


def test_start_sends_context_and_maps_dashboard_unconfigured():
    seen = {}

    def ok(req):
        seen.update(json.loads(req.content))
        return httpx.Response(
            201,
            json={
                "device_secret": "s",
                "user_code": "ABCD-EFGH",
                "verification_uri": "https://d/pair",
                "verification_uri_complete": "https://d/pair?code=ABCD-EFGH",
                "expires_in": 600,
                "interval": 3,
            },
        )

    st = pairing.start_pairing(_client(ok), loopback_port=5555, host_name="lap", client_name="box")
    assert st.user_code == "ABCD-EFGH" and "device_secret" not in repr(st)
    assert seen["loopback_port"] == 5555 and seen["host_name"] == "lap"
    assert seen["os"] in ("windows", "macos", "linux") and seen["client_name"] == "box"
    with pytest.raises(PairingError, match="DASHBOARD_URL"):
        pairing.start_pairing(_client(lambda r: err(503, "dashboard_unconfigured")))


def test_start_retries_a_cold_server():
    clock = Clock()
    n = {"i": 0}

    def handler(req):
        n["i"] += 1
        if n["i"] < 3:
            raise httpx.ReadTimeout("cold")
        return httpx.Response(
            201,
            json={
                "device_secret": "s",
                "user_code": "ABCD-EFGH",
                "verification_uri": "u",
                "verification_uri_complete": "https://d/pair",
            },
        )

    pairing.start_pairing(_client(handler), sleep=clock.sleep, clock=clock.now)
    assert n["i"] == 3


@pytest.mark.parametrize(
    "url",
    [
        "http://evil.example.com/pair",
        "ftp://d.example.com/",
        "https://user:pw@d.example.com/pair",
        "javascript:alert(1)",
        "https:///nohost",
    ],
)
def test_verification_uri_rejects_unsafe_urls(url):
    with pytest.raises(PairingError):
        pairing.check_verification_uri(url)


@pytest.mark.parametrize(
    "url",
    [
        "https://d.example.com/pair?code=A",
        "http://localhost:5173/pair",
        "http://127.0.0.1/p",
        "http://[::1]:3000/p",
    ],
)
def test_verification_uri_accepts_https_and_loopback_http(url):
    assert pairing.check_verification_uri(url) == url


# ---- loopback listener ------------------------------------------------------------------------


@pytest.fixture
def listener():
    ln = pairing.LoopbackListener()
    yield ln
    ln.close()


def _local(ln):
    return httpx.Client(base_url=f"http://127.0.0.1:{ln.port}")


def test_approved_page_has_the_nonce_script_csp_and_no_cors(listener):
    with _local(listener) as c:
        r = c.get("/approved")
    assert r.status_code == 200
    csp = r.headers["content-security-policy"]
    assert csp == f"default-src 'none'; script-src 'nonce-{listener.nonce}'; connect-src 'self'"
    assert f'<script nonce="{listener.nonce}">' in r.text and listener.csrf in r.text
    assert "history.replaceState" in r.text and "location.hash" in r.text
    assert (
        r.headers["referrer-policy"] == "no-referrer" and r.headers["cache-control"] == "no-store"
    )
    assert not any(h.lower().startswith("access-control-") for h in r.headers)
    assert "http://" not in r.text and "https://" not in r.text  # no external assets


def test_bind_happy_path_and_a_second_call_is_rejected(listener):
    with _local(listener) as c:
        ok = c.post("/bind", json={"bind": "b1", "csrf": listener.csrf})
        again = c.post("/bind", json={"bind": "b2", "csrf": listener.csrf})
    assert ok.status_code == 204 and listener.bind == "b1"
    assert again.status_code == 409 and again.content == b"" and listener.bind == "b1"


def test_bind_rejections_leave_the_listener_usable(listener):
    good = {"bind": "b", "csrf": listener.csrf}
    with _local(listener) as c:
        assert c.post("/bind", json={"bind": "b", "csrf": "wrong"}).status_code == 404
        assert c.post("/bind", json={"bind": "b"}).status_code == 404
        assert c.post("/bind", json={"bind": 5, "csrf": listener.csrf}).status_code == 404
        assert (
            c.post(
                "/bind", content=json.dumps(good), headers={"Content-Type": "text/plain"}
            ).status_code
            == 404
        )
        assert (
            c.post(
                "/bind", content=b"not json", headers={"Content-Type": "application/json"}
            ).status_code
            == 404
        )
        big = {"bind": "x" * 600, "csrf": listener.csrf}
        assert c.post("/bind", json=big).status_code == 404
        assert c.post("/bind", json=good, headers={"Host": "evil.example.com"}).status_code == 404
        assert (
            c.post("/bind", json=good, headers={"Host": f"localhost:{listener.port}"}).status_code
            == 404
        )
        assert listener.bind is None
        assert c.post("/bind", json=good).status_code == 204


def test_other_paths_methods_and_hosts_are_404(listener):
    with _local(listener) as c:
        for path in ("/", "/bind", "/approved/x", "/favicon.ico"):
            assert c.get(path).status_code == 404
        assert c.post("/approved", json={}).status_code == 404
        assert c.put("/bind", json={}).status_code in (404, 501)
        assert c.get("/approved", headers={"Host": "evil.example.com"}).status_code == 404


def test_listener_binds_loopback_only(listener):
    assert listener._httpd.server_address[0] == "127.0.0.1" and listener.port >= 1024


def test_bind_value_reaches_the_exchange_and_is_not_logged(caplog):
    caplog.set_level(logging.DEBUG)
    sent = []

    def handler(req):
        body = json.loads(req.content)
        if "bind" not in body:
            return httpx.Response(202, json={"status": "pending", "interval": 3})
        sent.append(body["bind"])
        return httpx.Response(200, json={"host": {"id": "h"}, "token": "cbht_t"})

    def start(req):
        return httpx.Response(
            201,
            json={
                "device_secret": "s",
                "user_code": "ABCD-EFGH",
                "verification_uri": "https://d/pair",
                "verification_uri_complete": "https://d/pair?code=ABCD-EFGH",
            },
        )

    out = []
    # now with the real listener: the fake browser POSTs to the port announced in /start
    ports = []

    def route2(req):
        if req.url.path.endswith("/start"):
            ports.append(json.loads(req.content)["loopback_port"])
        return start(req) if req.url.path.endswith("/start") else handler(req)

    def browser(url):
        with httpx.Client(base_url=f"http://127.0.0.1:{ports[0]}") as c:
            csrf = re.search(r'csrf: "([^"]+)"', c.get("/approved").text).group(1)
            assert c.post("/bind", json={"bind": "SECRET-BIND-1", "csrf": csrf}).status_code == 204

    pairing.pair(
        _client(route2), host_name="lap", out=out.append, open_browser=browser, sleep=lambda s: None
    )
    assert sent == ["SECRET-BIND-1"]
    assert "SECRET-BIND-1" not in caplog.text and "SECRET-BIND-1" not in "\n".join(out)
    # the listener is closed afterwards
    with pytest.raises(httpx.TransportError):
        httpx.get(f"http://127.0.0.1:{ports[0]}/approved", timeout=2)


def test_a_failed_browser_open_does_not_stop_pairing():
    def route(req):
        if req.url.path.endswith("/start"):
            return httpx.Response(
                201,
                json={
                    "device_secret": "s",
                    "user_code": "ABCD-EFGH",
                    "verification_uri": "u",
                    "verification_uri_complete": "https://d/pair?code=ABCD-EFGH",
                },
            )
        return httpx.Response(200, json={"host": {}, "token": "t"})

    def boom(url):
        raise RuntimeError("no browser")

    out = []
    pairing.pair(
        _client(route),
        host_name="h",
        out=out.append,
        open_browser=boom,
        sleep=lambda s: None,
        use_loopback=False,
    )
    assert any("https://d/pair?code=ABCD-EFGH" in line for line in out)


def test_listener_wait_wakes_once_then_sleeps():
    ln = pairing.LoopbackListener()
    try:
        assert ln._accept("b")
        t0 = time.monotonic()
        ln.wait(5)  # wakes immediately because the bind arrived
        assert time.monotonic() - t0 < 1
        t0 = time.monotonic()
        ln.wait(0.3)  # must now really wait
        assert time.monotonic() - t0 >= 0.25
    finally:
        ln.close()
