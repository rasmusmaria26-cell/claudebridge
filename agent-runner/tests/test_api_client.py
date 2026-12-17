import json

import httpx
import pytest

from claude_bridge_runner.api_client import ApiClient, ApiError, NetworkError
from claude_bridge_runner.result_reporter import REJECTED, REPORTED, SPOOLED, ResultReporter
from tests.conftest import TOKEN, make_config


def client_with(config, handler, sleeps=None):
    sleeps = sleeps if sleeps is not None else []
    return ApiClient(config, transport=httpx.MockTransport(handler), sleep=sleeps.append), sleeps


def test_sends_bearer_token_and_never_logs_it(config, caplog):
    seen = {}

    def handler(req):
        seen["auth"] = req.headers["authorization"]
        return httpx.Response(204)

    api, _ = client_with(config, handler)
    assert api.claim() is None
    assert seen["auth"] == f"Bearer {TOKEN}"
    assert TOKEN not in repr(config) and TOKEN not in caplog.text


def test_retries_5xx_with_exponential_backoff_then_succeeds(config):
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(503) if len(calls) < 3 else httpx.Response(200, json={"ok": 1})

    api, sleeps = client_with(config, handler)
    assert api.request("GET", "/x").json() == {"ok": 1}
    assert len(calls) == 3 and len(sleeps) == 2
    assert sleeps[1] >= sleeps[0] / 2  # backoff grows (with jitter)


def test_network_errors_raise_after_all_attempts(config):
    def handler(req):
        raise httpx.ConnectError("down")

    api, sleeps = client_with(config, handler)
    with pytest.raises(NetworkError):
        api.claim()
    assert len(sleeps) == config.max_retry_attempts - 1


def test_4xx_is_not_retried_and_parses_error_body(config):
    calls = []

    def handler(req):
        calls.append(1)
        body = {"error": {"code": "job_not_active", "message": "stop"}}
        return httpx.Response(409, json=body)

    api, _ = client_with(config, handler)
    with pytest.raises(ApiError) as exc:
        api.job_heartbeat("j1")
    assert exc.value.status == 409 and exc.value.code == "job_not_active" and len(calls) == 1


def test_429_is_retried(config):
    codes = iter([429, 200])
    api, _ = client_with(config, lambda r: httpx.Response(next(codes), json={}))
    assert api.request("GET", "/x").status_code == 200


def test_reporter_spools_when_offline_and_flushes_when_back(config):
    online = {"up": False}
    delivered = []

    def handler(req):
        if not online["up"]:
            raise httpx.ConnectError("down")
        delivered.append((req.url.path, json.loads(req.content)))
        return httpx.Response(200, json={"job_id": "j1"})

    api, _ = client_with(config, handler)
    reporter = ResultReporter(api, config.state_dir)
    assert reporter.report("complete", "j1", {"summary": "done"}) == SPOOLED
    assert reporter.flush_spool() == 0  # still offline: kept on disk
    assert len(list((config.state_dir / "pending").glob("*.json"))) == 1
    online["up"] = True
    assert reporter.flush_spool() == 1
    assert delivered == [("/api/v1/runner/jobs/j1/complete", {"summary": "done"})]
    assert not list((config.state_dir / "pending").glob("*.json"))


def test_reporter_drops_reports_the_server_rejects(config):
    def handler(req):
        return httpx.Response(409, json={"error": {"code": "job_not_active", "message": "stale"}})

    api, _ = client_with(config, handler)
    reporter = ResultReporter(api, config.state_dir)
    assert reporter.report("fail", "j1", {"error": "x"}) == REJECTED
    assert not (config.state_dir / "pending").exists()


def test_reporter_reports_normally_when_online(config):
    api, _ = client_with(config, lambda r: httpx.Response(200, json={}))
    assert (
        ResultReporter(api, config.state_dir).report("complete", "j", {"summary": "s"}) == REPORTED
    )


def test_make_config_fixture_used(root):
    assert make_config(root).agent_name == "beta"


def test_reporter_sanitizes_summary_on_waf_403_and_retries(config):
    sent = []

    def handler(req):
        body = json.loads(req.content)
        sent.append(body["summary"])
        if "<html>" in body["summary"]:
            return httpx.Response(403, text="<!DOCTYPE html><title>Blocked</title>")
        return httpx.Response(200, json={"job_id": "j1"})

    api, _ = client_with(config, handler)
    reporter = ResultReporter(api, config.state_dir)
    assert reporter.report("complete", "j1", {"summary": "Built <html>page</html> ok"}) == REPORTED
    assert len(sent) == 2
    assert "<html>" not in sent[1]
    assert "Built page ok" in sent[1]


def test_reporter_falls_back_to_minimal_summary_and_does_not_retry_json_forbidden(config):
    sent = []

    def handler(req):
        body = json.loads(req.content)
        sent.append(body["summary"])
        if "still-blocked" in body["summary"]:
            return httpx.Response(403, text="<!DOCTYPE html><title>Blocked</title>")
        return httpx.Response(200, json={"job_id": "j2"})

    api, _ = client_with(config, handler)
    reporter = ResultReporter(api, config.state_dir)
    assert reporter.report("complete", "j2", {"summary": "still-blocked CSS"}) == REPORTED
    assert len(sent) == 3
    assert "minimal" in sent[2] or "WAF block" in sent[2]

    # Real FastAPI 403 (code == "forbidden") is not treated as WAF and is rejected immediately.
    calls = []
    api2, _ = client_with(
        config,
        lambda r: (
            calls.append(1),
            httpx.Response(403, json={"error": {"code": "forbidden", "message": "not yours"}}),
        )[1],
    )
    assert ResultReporter(api2, config.state_dir).report("complete", "j3", {"summary": "ok"}) == REJECTED
    assert len(calls) == 1
