"""Offline unit tests — every request goes through httpx.MockTransport, so
``pytest`` passes with no control plane, no network, no credentials.

Run:  pip install -e '.[test]' && pytest
"""

import asyncio
import base64
import inspect
import json
import os
import re
import time

import httpx
import pytest

import platinum
from platinum import (
    AsyncPlatinum,
    AtomicReplaceUnsupportedError,
    AsyncProcess,
    AsyncSandbox,
    AuthenticationError,
    ConflictError,
    ExecResult,
    ForbiddenError,
    NotFoundError,
    Platinum,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    Process,
    ProcessEvent,
    ProcessLogs,
    RateLimitError,
    Sandbox,
    ServerError,
    Template,
    ValidationError,
    MAX_EXEC_TIMEOUT_MS,
    # private, but the projections' fallback behavior (only alias, only
    # env_name, neither) is easiest to pin directly rather than through a
    # route that always sends both.
    _to_binding,
    _to_sandbox_secrets,
)


def make_client(handler):
    return Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("resource_id", [
    ".", "..", "../templates/tpl_victim", "%2e%2e", "%252e%252e",
    "a/b", "a\\b", "a?b", "a#b", "a\n", "a\0", "", "a" * 129,
])
def test_sync_resource_ids_reject_before_http(resource_id):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError, match="1-128 characters") as error:
            dn.sandboxes.delete(resource_id)
        assert error.value.code == "invalid_resource_id"
    assert calls == []


def test_dot_only_secret_id_rejects_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError):
            dn.secrets.get("..")
    assert calls == []


def test_sync_unexpose_rejects_non_numeric_port_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError) as error:
            Sandbox(dn, "sbx_1").unexpose("..")  # type: ignore[arg-type]
        assert error.value.code == "invalid_port"
    assert calls == []


def test_resource_ids_preserve_valid_routes_and_low_level_escape_hatch():
    paths = []

    def handler(request):
        paths.append(request.url.path)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        dn.sandboxes.delete("sbx_valid-1")
        dn.request("GET", "/v1/templates/by-name", query={"name": "x"})
    assert paths == ["/v1/sandboxes/sbx_valid-1", "/v1/templates/by-name"]


def test_events_sends_limit_and_before_and_omits_them_when_unset():
    seen = []
    page = {"events": [], "next_cursor": None}

    def handler(request):
        seen.append((request.url.path, dict(request.url.params)))
        return httpx.Response(200, json=page)

    with make_client(handler) as dn:
        sbx = Sandbox(dn, "sbx_1")
        assert sbx.events(limit=2, before="evt_9") == page
        sbx.events()

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            assert await AsyncSandbox(adn, "sbx_1").events(limit=3) == page

    run(scenario())
    assert seen == [
        ("/v1/sandboxes/sbx_1/events", {"limit": "2", "before": "evt_9"}),
        ("/v1/sandboxes/sbx_1/events", {}),
        ("/v1/sandboxes/sbx_1/events", {"limit": "3"}),
    ]


def test_async_resource_id_rejects_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            with pytest.raises(ValidationError):
                await dn.sandboxes.delete("../templates/tpl_victim")
            with pytest.raises(ValidationError) as error:
                await AsyncSandbox(dn, "sbx_1").unexpose("..")  # type: ignore[arg-type]
            assert error.value.code == "invalid_port"

    run(scenario())
    assert calls == []


# ── constructor ────────────────────────────────────────────────────────────

def test_token_env_fallback(monkeypatch):
    monkeypatch.delenv("PT_TOKEN", raising=False)
    with pytest.raises(ValueError):
        Platinum(api_url="http://t")
    monkeypatch.setenv("PT_TOKEN", "env-tok")
    assert Platinum(api_url="http://t").token == "env-tok"


def test_api_url_trailing_slash():
    assert Platinum(token="t", api_url="http://a//").api_url == "http://a"


def test_api_url_defaults_to_hosted(monkeypatch):
    monkeypatch.delenv("PT_API_URL", raising=False)
    monkeypatch.delenv("PLATINUM_API_URL", raising=False)
    assert Platinum(token="t").api_url == "https://api.platinum.dev"
    monkeypatch.setenv("PLATINUM_API_URL", "http://p/")
    assert Platinum(token="t").api_url == "http://p"


# ── error mapping ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("status,code,cls", [
    (400, "bad_request", ValidationError),
    (401, "unauthorized", AuthenticationError),
    (403, "scope_forbidden", ForbiddenError),
    (404, "sandbox_not_found", NotFoundError),
    (409, "sandbox_not_running", ConflictError),
    (429, "rate_limited", RateLimitError),
    (500, "internal", ServerError),
])
def test_error_mapping(status, code, cls):
    dn = make_client(lambda req: httpx.Response(status, json={"error": "detail-here", "code": code}))
    with pytest.raises(cls) as ei:
        dn.sandboxes.get("sbx_x")
    assert isinstance(ei.value, PlatinumError)
    assert ei.value.code == code
    # message is actionable from a bare log line: carries code AND detail
    assert code in str(ei.value)
    assert "detail-here" in str(ei.value)


def test_retry_after_seconds():
    dn = make_client(lambda req: httpx.Response(
        429, json={"error": "slow", "code": "rate_limited"}, headers={"retry-after": "17"}))
    with pytest.raises(RateLimitError) as ei:
        dn.me()
    assert ei.value.retry_after_seconds == 17


def test_transport_errors_wrapped():
    def boom(req):
        raise httpx.ConnectError("refused")
    dn = make_client(boom)
    with pytest.raises(PlatinumConnectionError):
        dn.me()

    def slow(req):
        raise httpx.ReadTimeout("too slow")
    dn2 = make_client(slow)
    with pytest.raises(PlatinumTimeoutError):
        dn2.me()


def test_redirects_followed():
    def handler(req):
        if req.url.path == "/v1/orgs":
            return httpx.Response(308, headers={"location": "http://t/v1/orgs/"})
        return httpx.Response(200, json={"rows": []})
    dn = make_client(handler)
    assert dn.request("GET", "/v1/orgs") == {"rows": []}


# ── exec / run_code ────────────────────────────────────────────────────────

def test_exec_normalizes_missing_fields():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"ok": True, "exit_code": 0}}))
    r = Sandbox(dn, "sbx_1").exec("true")
    assert r.stdout == "" and r.stderr == "" and r.exit_code == 0
    assert r.check() is r


def test_exec_check_raises_with_stderr():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"stderr": "ka-boom", "exit_code": 3}}))
    r = Sandbox(dn, "sbx_1").exec(["false"])
    with pytest.raises(PlatinumError) as ei:
        r.check()
    assert ei.value.code == "exec_nonzero_exit"
    assert "ka-boom" in str(ei.value)


def test_exec_accepts_string_command():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"result": {"exit_code": 0}})
    dn = make_client(handler)
    Sandbox(dn, "sbx_1").exec("echo hi && ls")
    assert bodies[0]["cmd"] == "echo hi && ls"


def test_run_code_lang_omitted_unless_set():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"stdout": "42", "exit_code": 0, "duration_ms": 7, "lang": "python"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    r = sbx.run_code("print(42)")
    assert "lang" not in bodies[0]
    assert r.duration_ms == 7 and r.lang == "python"
    sbx.run_code("console.log(1)", lang="node")
    assert bodies[1]["lang"] == "node"


# A hosted exec is cut by the edge long before the API's own ceiling: measured
# against the hosted API, ``sleep 30`` returned in 30.2s while ``sleep 110``
# failed at 90.2s with an HTML error page and no error code. The SDK does NOT
# refuse an over-budget ``timeout_ms``: everything up to ~90s works today, and a
# generous deadline on a command that finishes in seconds must keep working. It
# sends what the caller asked for and reports what the API says actually applied.

def test_exec_budget_is_the_edge_cut_minus_dispatch_headroom():
    assert MAX_EXEC_TIMEOUT_MS == 85_000
    assert MAX_EXEC_TIMEOUT_MS < 90_000   # measured cut


@pytest.mark.parametrize("call", [
    lambda sbx: sbx.exec(["sleep", "110"], timeout_ms=MAX_EXEC_TIMEOUT_MS + 1),
    lambda sbx: sbx.sh("sleep 110", timeout_ms=240_000),
])
def test_over_budget_exec_timeout_is_sent_and_the_clamp_surfaces(call):
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "result": {"exit_code": -1, "error": "timeout"},
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    dn = make_client(handler)
    r = call(Sandbox(dn, "sbx_1"))            # no exception
    assert bodies[0]["timeout_ms"] > MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms_clamped is True
    assert r.exit_code == -1
    assert r.error == "timeout"


def test_run_code_reports_the_clamp_too():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "stdout": "", "exit_code": -1, "lang": "python",
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    r = Sandbox(make_client(handler), "sbx_1").run_code("time.sleep(110)", timeout_ms=300_000)
    assert bodies[0]["timeout_ms"] == 300_000
    assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms_clamped is True


def test_async_over_budget_exec_timeout_is_sent_and_the_clamp_surfaces():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "result": {"exit_code": -1, "error": "timeout"},
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t",
                                 transport=httpx.MockTransport(handler)) as dn:
            r = await AsyncSandbox(dn, "sbx_1").exec(["sleep", "110"], timeout_ms=240_000)
            assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
            assert r.timeout_ms_clamped is True
    run(go())
    assert bodies[0]["timeout_ms"] == 240_000


def test_in_budget_exec_is_unchanged_and_reports_no_clamp():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"result": {"stdout": "ok", "exit_code": 0}})

    dn = make_client(handler)
    r = Sandbox(dn, "sbx_1").exec(["sleep", "60"], timeout_ms=MAX_EXEC_TIMEOUT_MS)
    assert r.stdout == "ok"
    assert bodies[0]["timeout_ms"] == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms is None
    assert r.timeout_ms_clamped is None
    Sandbox(dn, "sbx_1").exec("true")
    assert bodies[1]["timeout_ms"] == 30_000


# Since 2026-12-05 the API answers an exec whose timeout_ms is over
# MAX_EXEC_TIMEOUT_MS as a stream: 200 at once, a space every 15 s while the
# command runs, then the JSON body (header x-pt-exec-streamed: 1). JSON allows
# leading whitespace, so the SDK reads it like any other answer; pinned here so
# a stricter parser cannot creep in.
_STREAMED_HEADERS = {"content-type": "application/json", "x-pt-exec-streamed": "1"}
_STREAMED_BODY = json.dumps({"result": {"ok": True, "stdout": "done\n", "exit_code": 0}}).encode()


def test_streamed_exec_answer_parses_as_the_result():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, headers=_STREAMED_HEADERS, content=iter([b" ", b" ", b" ", _STREAMED_BODY]))

    r = Sandbox(make_client(handler), "sbx_1").sh("sleep 100; echo done", timeout_ms=150_000)
    assert bodies[0]["timeout_ms"] == 150_000
    assert r.stdout == "done\n"
    assert r.exit_code == 0
    assert r.timeout_ms_clamped is None


def test_streamed_exec_error_body_raises_with_the_body():
    def handler(req):
        return httpx.Response(200, headers=_STREAMED_HEADERS, content=iter([b" ", json.dumps(
            {"error": "the command ran, but its output is larger", "code": "output_too_large", "max_bytes": 16777216}).encode()]))

    with pytest.raises(PlatinumError) as ei:
        Sandbox(make_client(handler), "sbx_1").exec(["sh", "-c", "yes"], timeout_ms=150_000)
    assert ei.value.code == "exec_failed"
    assert ei.value.body["code"] == "output_too_large"


def test_async_streamed_exec_answer_parses_as_the_result():
    async def chunks():
        for c in (b" ", b" ", _STREAMED_BODY):
            yield c

    def handler(req):
        return httpx.Response(200, headers=_STREAMED_HEADERS, content=chunks())

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            r = await AsyncSandbox(dn, "sbx_1").exec(["sh", "-c", "sleep 100; echo done"], timeout_ms=150_000)
            assert r.stdout == "done\n"
            assert r.exit_code == 0
    run(go())


# ── waits ──────────────────────────────────────────────────────────────────

def test_wait_running_polls_at_least_once():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "running"}))
    assert Sandbox(dn, "sbx_1").wait_running(timeout=0)["state"] == "running"


def test_wait_state_timeout_and_terminal():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "stopping"}))
    with pytest.raises(PlatinumTimeoutError):
        Sandbox(dn, "sbx_1").wait_state("stopped", timeout=0.05, interval=0.02)

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "failed-start"}))
    with pytest.raises(PlatinumError) as ei:
        Sandbox(dn2, "sbx_1").wait_running(timeout=0.2)
    assert ei.value.code == "terminal_state"


# The API caps a ``?wait_for_state=`` hold at 60s and then answers with whatever
# state the row is in. Found on a rig (2026-10-14): a first boot of an
# S3-chunked template took longer than that, so a waited create returned a
# ``provisioning`` sandbox and the next files.write got 409 sandbox_not_running.
# Each mocked response advances a fake clock by the time that call would have
# taken, and sleeps advance it instead of blocking, so minutes of simulated
# time run instantly.

class _Clock:
    def __init__(self, monkeypatch, script):
        self.now = 1_000_000.0
        self.script = script
        self.calls = []
        real_async_sleep = asyncio.sleep

        def _sleep(sec):
            self.now += sec

        async def _async_sleep(sec, *a, **k):
            self.now += sec
            await real_async_sleep(0)

        monkeypatch.setattr(platinum.time, "time", lambda: self.now)
        monkeypatch.setattr(platinum.time, "sleep", _sleep)
        monkeypatch.setattr(platinum.aio.asyncio, "sleep", _async_sleep)

    def handler(self, req):
        step = self.script[min(len(self.calls), len(self.script) - 1)]
        self.calls.append(f"{req.method} {req.url.path}")
        self.now += step[1]
        row = {"id": "sbx_1", "state": step[0], "hostId": "h", "host_id": "h",
               "errorMessage": step[2] if len(step) > 2 else None}
        return httpx.Response(201 if req.method == "POST" else 200, json=row)


def _async_client(handler):
    return AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def test_waited_create_running_within_first_hold(monkeypatch):
    clk = _Clock(monkeypatch, [("running", 5)])
    make_client(clk.handler).sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=180_000)
    assert clk.calls == ["POST /v1/sandboxes"]


def test_waited_create_keeps_waiting_past_the_60s_hold(monkeypatch):
    script = [("provisioning", 60), ("provisioning", 50), ("running", 10)]
    clk = _Clock(monkeypatch, script)
    make_client(clk.handler).sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=180_000)
    assert clk.calls == ["POST /v1/sandboxes", "GET /v1/sandboxes/sbx_1", "GET /v1/sandboxes/sbx_1"]

    clk = _Clock(monkeypatch, script)

    async def main():
        async with _async_client(clk.handler) as dn:
            await dn.sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=180_000)
    run(main())
    assert clk.calls == ["POST /v1/sandboxes", "GET /v1/sandboxes/sbx_1", "GET /v1/sandboxes/sbx_1"]


def test_waited_create_times_out_with_a_typed_error(monkeypatch):
    clk = _Clock(monkeypatch, [("provisioning", 60)])
    with pytest.raises(PlatinumTimeoutError) as ei:
        make_client(clk.handler).sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=180_000)
    assert "sbx_1" in str(ei.value) and "provisioning" in str(ei.value)


def test_waited_create_terminal_state_raises_at_once(monkeypatch):
    clk = _Clock(monkeypatch, [("provisioning", 60), ("failed-provision", 0.1, "image pull failed")])
    with pytest.raises(PlatinumError) as ei:
        make_client(clk.handler).sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=180_000)
    assert not isinstance(ei.value, PlatinumTimeoutError)
    assert ei.value.code == "terminal_state"
    assert "failed-provision: image pull failed" in str(ei.value)
    assert len(clk.calls) == 2


def test_waited_start_keeps_waiting_past_the_60s_hold(monkeypatch):
    clk = _Clock(monkeypatch, [("starting", 60), ("running", 10)])
    out = Sandbox(make_client(clk.handler), "sbx_1").start(wait_for_running=True, wait_timeout_ms=120_000)
    assert out["state"] == "running"
    assert clk.calls == ["POST /v1/sandboxes/sbx_1/start", "GET /v1/sandboxes/sbx_1"]

    clk = _Clock(monkeypatch, [("starting", 60), ("running", 10)])

    async def main():
        async with _async_client(clk.handler) as dn:
            return await AsyncSandbox(dn, "sbx_1").start(wait_for_running=True, wait_timeout_ms=120_000)
    assert run(main())["state"] == "running"


# The total wait is bounded by wait_timeout_ms: each poll's request timeout is
# the time left, and a POST that already spent the budget does not poll again.

def test_waited_create_poll_timeout_is_clamped_to_the_time_left(monkeypatch):
    clk = _Clock(monkeypatch, [("provisioning", 60), ("running", 1)])
    timeouts = []

    def handler(req):
        if req.method == "GET":
            timeouts.append(req.extensions["timeout"]["read"])
        return clk.handler(req)
    make_client(handler).sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=90_000)
    assert timeouts == [pytest.approx(30.0)]  # 90 s budget - 60 s POST hold, not the client's 60 s default


def test_waited_lifecycle_call_that_spent_its_budget_raises_without_polling(monkeypatch):
    clk = _Clock(monkeypatch, [("starting", 30)])
    with pytest.raises(PlatinumTimeoutError) as ei:
        Sandbox(make_client(clk.handler), "sbx_1").start(wait_for_running=True, wait_timeout_ms=30_000)
    assert "starting" in str(ei.value)
    assert clk.calls == ["POST /v1/sandboxes/sbx_1/start"]

    clk = _Clock(monkeypatch, [("starting", 30)])

    async def main():
        async with _async_client(clk.handler) as dn:
            await AsyncSandbox(dn, "sbx_1").start(wait_for_running=True, wait_timeout_ms=30_000)
    with pytest.raises(PlatinumTimeoutError):
        run(main())
    assert clk.calls == ["POST /v1/sandboxes/sbx_1/start"]


def _slow_get_handler(delay):
    async def handler(req):
        if req.method == "POST":
            return httpx.Response(201, json={"id": "sbx_1", "state": "provisioning", "host_id": "h"})
        await asyncio.sleep(delay)  # answers `running`, but too late
        return httpx.Response(200, json={"id": "sbx_1", "state": "running", "hostId": "h"})
    return handler


def test_async_waited_create_slow_poll_cannot_overrun_the_budget():
    async def main():
        async with _async_client(_slow_get_handler(0.3)) as dn:
            t0 = time.monotonic()
            with pytest.raises(PlatinumTimeoutError) as ei:
                await dn.sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=40)
            return time.monotonic() - t0, ei.value
    elapsed, err = run(main())
    assert elapsed < 0.2
    assert "provisioning" in str(err)


def test_async_waited_create_cancellation_stops_the_wait():
    async def main():
        async with _async_client(_slow_get_handler(5)) as dn:
            task = asyncio.ensure_future(
                dn.sandboxes.create(template="t", wait_for_running=True, wait_timeout_ms=10_000))
            await asyncio.sleep(0.05)
            t0 = time.monotonic()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            return time.monotonic() - t0
    assert run(main()) < 0.1


# ── create / list / connect ────────────────────────────────────────────────

def test_create_wait_timeout_ms_implies_wait():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
    dn = make_client(handler)
    dn.sandboxes.create(template="t", wait_timeout_ms=5000)
    assert seen[0] == {"wait_for_state": "running", "wait_timeout_ms": "5000"}
    dn.sandboxes.create(template="t")
    assert seen[1] == {}


def test_create_serializes_template_without_nulls():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})
    dn = make_client(handler)
    dn.sandboxes.create(image=Template.from_alpine_image("3.20").run_cmd("true"))
    img = bodies[0]["image"]
    assert img["base_image"] == "alpine:3.20"
    assert "entrypoint" not in img and "ready_cmd" not in img and "default_cpu" not in img


def test_connect_hydrates_and_404s():
    def handler(req):
        if req.url.path.endswith("sbx_ok"):
            return httpx.Response(200, json={"id": "sbx_ok", "state": "running", "name": "web", "hostId": "h9"})
        return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
    dn = make_client(handler)
    sbx = dn.sandboxes.connect("sbx_ok")
    assert sbx.name == "web" and sbx.host_id == "h9"
    with pytest.raises(NotFoundError):
        dn.sandboxes.connect("sbx_missing")


def test_iter_walks_pages():
    pages = {0: {"rows": [{"id": "a"}, {"id": "b"}], "total": 3, "has_more": True},
             2: {"rows": [{"id": "c"}], "total": 3, "has_more": False}}
    def handler(req):
        return httpx.Response(200, json=pages[int(req.url.params["offset"])])
    dn = make_client(handler)
    assert [s["id"] for s in dn.sandboxes.iter(page_size=2)] == ["a", "b", "c"]


# ── files / networking params ──────────────────────────────────────────────

def test_files_delete_recurse_param():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"ok": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.files.delete("/tmp/dir", recurse=True)
    assert seen[0].get("recurse") == "true"
    sbx.files.delete("/tmp/f")
    assert "recurse" not in seen[1]


def test_files_write_atomic_uses_its_own_route():
    seen = []
    def handler(req):
        seen.append((req.url.path, dict(req.url.params), req.read()))
        return httpx.Response(200, json={"ok": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.files.write("/tmp/f", b"hi")
    sbx.files.write("/tmp/f", b"hi", atomic=False)
    sbx.files.write("/tmp/f", b"hi", atomic=True)
    sbx.files.replace_file("/tmp/f", b"hi")
    # A DIFFERENT path, not a query flag: an old control plane would ignore the
    # flag and answer a plain in-place write with 200.
    assert seen[0][0] == "/v1/sandboxes/sbx_1/files"
    assert seen[1][0] == "/v1/sandboxes/sbx_1/files"
    assert seen[2][0] == "/v1/sandboxes/sbx_1/files/atomic"
    # And neither path grows a new query key.
    assert "atomic" not in seen[0][1]
    assert "atomic" not in seen[2][1]
    # replace_file IS write(atomic=True) — same route, params and body.
    assert seen[3] == seen[2]


def test_files_replace_file_raises_on_a_control_plane_without_the_route():
    # Exactly what a CP that predates atomic replace does: /files answers 200,
    # /files/atomic does not exist at all.
    seen = []
    def handler(req):
        seen.append(req.url.path)
        if req.url.path.endswith("/files/atomic"):
            return httpx.Response(404, json={"error": "no such route", "code": "not_found"})
        return httpx.Response(200, json={"ok": True})
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(AtomicReplaceUnsupportedError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert e.value.status == 404 and e.value.code == "atomic_replace_unsupported"
    with pytest.raises(AtomicReplaceUnsupportedError):
        sbx.files.write("/tmp/f", b"hi", atomic=True)
    # The point of the design: nothing was written in place behind the caller's
    # back, because the request could not be mistaken for a plain one.
    assert all(p.endswith("/files/atomic") for p in seen)
    # The plain write still works against that same old control plane.
    sbx.files.write("/tmp/f", b"hi")
    assert seen[-1] == "/v1/sandboxes/sbx_1/files"


def test_files_atomic_keeps_a_missing_sandbox_a_not_found():
    def handler(req):
        return httpx.Response(404, json={"error": "sandbox not found", "code": "sandbox_not_found"})
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(NotFoundError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert not isinstance(e.value, AtomicReplaceUnsupportedError)


def test_files_replace_file_surfaces_the_old_agent_conflict():
    def handler(req):
        return httpx.Response(409, json={
            "error": "this sandbox's in-VM agent predates atomic replace",
            "code": "atomic_write_unsupported",
            "agent_error": "unknown op: replace_file",
        })
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(ConflictError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert e.value.code == "atomic_write_unsupported"


def test_async_files_write_atomic_uses_its_own_route():
    async def main():
        seen = []
        def handler(req):
            seen.append((req.url.path, dict(req.url.params), req.read()))
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = AsyncSandbox(dn, "sbx_1")
            await sbx.files.write("/tmp/f", b"hi")
            await sbx.files.write("/tmp/f", b"hi", atomic=True)
            await sbx.files.replace_file("/tmp/f", b"hi")
        assert seen[0][0] == "/v1/sandboxes/sbx_1/files"
        assert seen[1][0] == "/v1/sandboxes/sbx_1/files/atomic"
        assert "atomic" not in seen[1][1]
        assert seen[2] == seen[1]
    run(main())


def test_async_files_replace_file_raises_on_a_control_plane_without_the_route():
    async def main():
        def handler(req):
            if req.url.path.endswith("/files/atomic"):
                return httpx.Response(404, json={"error": "no such route", "code": "not_found"})
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = AsyncSandbox(dn, "sbx_1")
            with pytest.raises(AtomicReplaceUnsupportedError):
                await sbx.files.replace_file("/tmp/f", b"hi")
            # The plain write is unaffected by the missing route.
            await sbx.files.write("/tmp/f", b"hi")
    run(main())


def test_files_exists():
    def handler(req):
        if req.url.params.get("path") == "/there":
            return httpx.Response(200, json={"ok": True, "size": 1, "mode": 420})
        return httpx.Response(404, json={"error": "no such file", "code": "not_found"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    assert sbx.files.exists("/there") is True
    assert sbx.files.exists("/nope") is False


def test_expose_optional_params():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"url": "u", "port": 8080, "sandbox_id": "sbx_1", "public": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.expose(8080, public=True, ttl_seconds=60)
    assert bodies[0] == {"port": 8080, "public": True, "ttl_seconds": 60}
    sbx.expose(8080)
    assert bodies[1] == {"port": 8080}


def test_expose_tcp_sends_protocol_and_caches_the_tcp_address():
    bodies = []
    res = {"url": "tcp://25565-x.sbx.platinum.dev:20001", "port": 25565, "sandbox_id": "sbx_1", "public": True,
           "protocol": "tcp", "host": "25565-x.sbx.platinum.dev", "public_port": 20001}
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json=res)
    sbx = Sandbox(make_client(handler), "sbx_1")
    out = sbx.expose(25565, protocol="tcp")
    assert bodies[0] == {"port": 25565, "protocol": "tcp"}
    assert (out["host"], out["public_port"]) == ("25565-x.sbx.platinum.dev", 20001)
    assert sbx.exposed_url(25565) == "tcp://25565-x.sbx.platinum.dev:20001"
    sbx.expose(25565, protocol="tcp", proxy_protocol=True)
    assert bodies[1] == {"port": 25565, "protocol": "tcp", "proxy_protocol": True}


def test_files_watch_parses_sse():
    sse = (b"event: ready\nid: 1\ndata: ok\n\n"
           b"event: change\nid: 2\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/a.txt\"}\n\n"
           b"event: heartbeat\nid: 3\ndata: ok\n\n")
    dn = make_client(lambda req: httpx.Response(200, content=sse))
    events = list(Sandbox(dn, "sbx_1").files.watch("/w", max_seconds=5))
    assert [e["event"] for e in events] == ["ready", "change", "heartbeat"]
    assert events[1]["data"]["path"] == "/w/a.txt"


# ── Template builder ───────────────────────────────────────────────────────

def test_template_specs_never_emit_none():
    t = Template.from_python_image("3.12-slim").pip_install(["fastapi"])
    for spec in (t.to_spec("x"), t.to_image_spec()):
        assert all(v is not None for v in spec.values()), spec
    with_ep = Template.from_alpine_image("3.20").entrypoint("sleep inf")
    assert with_ep.to_image_spec()["entrypoint"] == "sleep inf"
    assert "ready_cmd" not in with_ep.to_image_spec()


def test_run_code_context_sends_context_and_reads_results():
    seen = []
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(200, json={
            "stdout": "", "stderr": "", "exit_code": 1, "lang": "python", "context": "main",
            "context_started": True, "results": [{"type": "text/plain", "data": "42"}],
            "exception": {"name": "NameError", "value": "y", "traceback": "tb"}})
    sbx = Sandbox(make_client(handler), "sbx_1")
    r = sbx.run_code("x + 1", context="main", reset=True)
    assert seen[0] == {"code": "x + 1", "timeout_ms": 30000, "context": "main", "reset": True}
    assert r.results == [{"type": "text/plain", "data": "42"}]
    assert r.exception["name"] == "NameError"
    assert r.context_started is True
    sbx.run_code("print(1)")
    assert seen[1] == {"code": "print(1)", "timeout_ms": 30000}


def test_sandbox_keys_routes():
    import datetime as _dt
    seen = []
    key = {"id": "key_1", "name": "child", "prefix": "pt_live_ab", "scopes": ["sandbox:sbx_1"],
           "sandbox_id": "sbx_1", "parent_key_id": "key_0",
           "created_at": "2026-11-28T00:00:00Z", "expires_at": "2026-11-29T00:00:00Z"}
    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
        if req.method == "POST":
            return httpx.Response(201, json={**key, "token": "pt_live_ab_cd"})
        if req.method == "GET":
            return httpx.Response(200, json={"keys": [key]})
        return httpx.Response(200, json={"id": "key_1", "revoked": True})
    sbx = Sandbox(make_client(handler), "sbx_1")
    when = _dt.datetime(2026, 11, 29, tzinfo=_dt.timezone.utc)
    assert sbx.create_key("child", expires_at=when)["token"] == "pt_live_ab_cd"
    assert seen[0] == ("POST", "/v1/sandboxes/sbx_1/keys", {"name": "child", "expires_at": "2026-11-29T00:00:00+00:00"})
    sbx.create_key()
    assert seen[1][2] == {}
    assert [k["id"] for k in sbx.list_keys()] == ["key_1"]
    assert sbx.revoke_key("key_1") == {"id": "key_1", "revoked": True}
    assert seen[3][:2] == ("DELETE", "/v1/sandboxes/sbx_1/keys/key_1")
    with pytest.raises(ValueError, match="timezone-aware"):
        sbx.create_key(expires_at=_dt.datetime(2026, 11, 29))


def test_template_stateful_sends_capture_fields():
    plain = Template.from_alpine_image("3.20").to_spec("plain")
    assert "capture" not in plain and "capture_condition" not in plain
    spec = (Template.from_alpine_image("3.20")
            .entrypoint("sh /app/serve.sh")
            .stateful({"cmd": "test -f /tmp/ready", "timeoutSec": 300}, {"PROJECT": "p1"})
            .to_spec("warm"))
    assert spec["capture"] == "stateful"
    assert spec["capture_condition"] == {"cmd": "test -f /tmp/ready", "timeoutSec": 300}
    assert spec["capture_env"] == {"PROJECT": "p1"}
    bare = Template.from_alpine_image("3.20").stateful().to_spec("warm-now")
    assert bare["capture"] == "stateful" and "capture_condition" not in bare

    seen = {}
    def handler(req):
        if req.method == "POST":
            seen["path"] = req.url.path
            seen["body"] = json.loads(req.content)
            return httpx.Response(202, json={"id": "tpl_w"})
        if req.url.path == "/v1/templates/tpl_w":
            return httpx.Response(200, json={"id": "tpl_w", "state": "ready"})
        return httpx.Response(200, json=[{"id": "tpl_w", "state": "ready"}])
    (Template.from_alpine_image("3.20")
     .stateful({"http": {"port": 8000, "path": "/health"}})
     .build(make_client(handler), "warm-http", wait_ms=60_000))
    assert seen["path"] == "/v1/templates/from-spec"
    assert seen["body"]["capture_condition"] == {"http": {"port": 8000, "path": "/health"}}


def test_template_stateful_refuses_inline_image():
    with pytest.raises(ValueError, match="inline image cannot be captured"):
        Template.from_alpine_image("3.20").stateful().to_image_spec()


def test_template_container_runtime_emits_kernel_module_capability():
    spec = (Template.from_node_image("22-bookworm")
            .container_runtime()
            .to_spec("ci-worker"))
    assert {"op": "kernel_modules", "profile": "container"} in spec["steps"]


def test_template_dataclass_compat():
    """0.1.0 shipped Template as a dataclass — construction patterns, equality
    and asdict from that release must keep working."""
    import dataclasses
    t1 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])   # positional, 0.1.0-style
    t2 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])
    assert t1 == t2
    assert dataclasses.asdict(t1)["base"] == "alpine:3.20"
    assert Template("a") != Template("b")


def test_template_build_ready_and_timeout():
    polls = {"n": 0}
    def handler(req):
        if req.method == "POST":
            return httpx.Response(200, json={"id": "tpl_9"})
        if req.url.path == "/v1/templates/tpl_9":   # detail row carries the logs
            return httpx.Response(200, json={"id": "tpl_9", "state": "ready", "buildLogs": "step 1/1 done"})
        polls["n"] += 1
        state = "ready" if polls["n"] > 1 else "building"
        return httpx.Response(200, json=[{"id": "tpl_9", "state": state}])
    dn = make_client(handler)
    r = Template.from_alpine_image("3.20").build(dn, "sdk-unit", wait_ms=60_000)
    assert r["state"] == "ready"
    assert r["build_logs"] == "step 1/1 done"

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "tpl_9"})
                      if req.method == "POST" else httpx.Response(200, json=[{"id": "tpl_9", "state": "building"}]))
    with pytest.raises(PlatinumTimeoutError):
        Template.from_alpine_image("3.20").build(dn2, "sdk-unit", wait_ms=1)


# ── async client ───────────────────────────────────────────────────────────

def make_async_client(handler):
    return AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def test_async_basic_flow():
    async def main():
        def handler(req):
            p = req.url.path
            if p == "/v1/sandboxes" and req.method == "POST":
                return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
            if p.endswith("/exec"):
                return httpx.Response(200, json={"result": {"exit_code": 0}})
            if p == "/v1/sandboxes/sbx_404":
                return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = await dn.sandboxes.create(template="t", wait_for_running=True)
            r = await sbx.exec("true")
            assert isinstance(r, ExecResult) and r.stdout == ""
            with pytest.raises(NotFoundError):
                await dn.sandboxes.get("sbx_404")
    run(main())


def test_async_iter_and_watch():
    async def main():
        pages = {0: {"rows": [{"id": "a"}], "total": 2, "has_more": True},
                 1: {"rows": [{"id": "b"}], "total": 2, "has_more": False}}
        sse = (b"event: ready\ndata: ok\n\n"
               b"event: change\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/x\"}\n\n")
        def handler(req):
            if req.url.path == "/v1/sandboxes":
                return httpx.Response(200, json=pages[int(req.url.params["offset"])])
            if req.url.path.endswith("/files/watch"):
                return httpx.Response(200, content=sse)
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            got = [s["id"] async for s in dn.sandboxes.iter(page_size=1)]
            assert got == ["a", "b"]
            from platinum.aio import AsyncSandbox
            sb = AsyncSandbox(dn, "sbx_1")
            events = [e async for e in sb.files.watch("/w", max_seconds=5)]
            assert [e["event"] for e in events] == ["ready", "change"]
    run(main())


def test_children_route_mirrored_sync_and_async():
    """children() shipped on the sync client only; pin the route on both so the
    async twin cannot come back as a differently-shaped stub."""
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json=[{"id": "sbx_kid"}])

    assert [r["id"] for r in make_client(handler).sandboxes.children("sbx_p")] == ["sbx_kid"]

    async def main():
        async with make_async_client(handler) as dn:
            assert [r["id"] for r in await dn.sandboxes.children("sbx_p")] == ["sbx_kid"]
    run(main())

    assert seen == [("GET", "/v1/sandboxes/sbx_p/children")] * 2


def test_list_parent_filters_mirrored_sync_and_async():
    """The other half of parent/child listing. Both clients must accept
    parent_id/roots_only AND put them on the wire identically — including
    'none', the server's sentinel for "no parent", and roots_only winning over
    a parent_id given alongside it."""
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"rows": [], "total": 0, "has_more": False})

    dn = make_client(handler)
    dn.sandboxes.list(parent_id="sbx_p")
    dn.sandboxes.list(roots_only=True, parent_id="sbx_p")

    async def main():
        async with make_async_client(handler) as adn:
            await adn.sandboxes.list(parent_id="sbx_p")
            await adn.sandboxes.list(roots_only=True, parent_id="sbx_p")
    run(main())

    assert seen[:2] == [{"paginated": "true", "limit": "50", "offset": "0", "parent_id": "sbx_p"},
                        {"paginated": "true", "limit": "50", "offset": "0", "parent_id": "none"}]
    assert seen[2:] == seen[:2]


# ── org secrets ────────────────────────────────────────────────────────────

SECRET = {
    "id": "sec_01J", "name": "stripe", "description": "live key", "current_gen": 3,
    "allow": ["api.stripe.com"], "headers": ["authorization"], "on_echo": "block",
    "created_at": "2026-07-29T00:00:00.000Z", "created_by": "usr_1", "last_used_at": None,
}
BINDING = {
    "id": "sb_01J", "sandbox_id": "sbx_1", "secret_id": "sec_01J", "env_name": "STRIPE",
    "created_at": "2026-07-29T00:00:00.000Z", "revoked_at": None,
}


def test_secrets_create_body_and_projection():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    s = dn.secrets.create("stripe", "sk_live_x", allow=["api.stripe.com"], headers=["authorization"])
    assert seen[0][:2] == ("POST", "/v1/secrets")
    assert seen[0][2] == {"name": "stripe", "value": "sk_live_x",
                          "allow": ["api.stripe.com"], "headers": ["authorization"]}
    assert s["name"] == "stripe" and s["current_gen"] == 3
    # unset optionals are ABSENT, not null
    assert "description" not in seen[0][2] and "on_echo" not in seen[0][2]


@pytest.mark.parametrize("bad", ["*.s3.amazonaws.com", "*", "api.*.com"])
def test_secrets_wildcard_allow_refused_before_the_wire(bad):
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[bad], headers=["x"])
    assert ei.value.code == "wildcard_allow_forbidden"
    # update() guards the same field for the same reason
    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.update("sec_01J", allow=[bad])
    assert ei2.value.code == "wildcard_allow_forbidden"
    assert calls == []


def test_secrets_empty_allow_refused():
    dn = make_client(lambda req: httpx.Response(201, json=SECRET))
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[], headers=["x"])
    assert ei.value.code == "invalid_allow"


def test_secrets_list_normalizes_both_page_shapes():
    wire = make_client(lambda req: httpx.Response(
        200, json={"rows": [SECRET], "next_cursor": "sec_01H", "limit": 50}))
    a = wire.secrets.list(limit=2, cursor="sec_01K")
    assert [x["id"] for x in a["items"]] == ["sec_01J"]
    assert a["cursor"] == "sec_01H"

    contract = make_client(lambda req: httpx.Response(
        200, json={"items": [SECRET], "total": 1, "cursor": None}))
    b = contract.secrets.list()
    assert b["total"] == 1 and b["cursor"] is None


def test_secrets_routes_and_bindings():
    seen = []

    def handler(req):
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body))
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "GET":
            return httpx.Response(200, json={**SECRET, "bindings": [BINDING]})
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "DELETE":
            return httpx.Response(200, json={"id": "sec_01J", "name": "stripe",
                                             "deleted": True, "value_erased": True})
        if req.url.path == "/v1/secrets/bindings":
            return httpx.Response(201, json=BINDING)
        if req.url.path.startswith("/v1/secrets/bindings/"):
            return httpx.Response(200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"})
        return httpx.Response(200, json=SECRET)

    dn = make_client(handler)

    detail = dn.secrets.get("sec_01J")
    assert [b["env_name"] for b in detail["bindings"]] == ["STRIPE"]

    dn.secrets.rotate("sec_01J", "sk_live_new")
    assert seen[1][:2] == ("POST", "/v1/secrets/sec_01J/versions")
    assert seen[1][2] == {"value": "sk_live_new"}

    dn.secrets.update("sec_01J", description="d", headers=["x-api-key"])
    assert seen[2][0] == "PATCH" and seen[2][2] == {"description": "d", "headers": ["x-api-key"]}

    assert dn.secrets.delete("sec_01J")["value_erased"] is True

    b = dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE")
    # BOTH spellings on the wire, always equal, so a control plane that only
    # knows one of them still understands the request.
    assert seen[4][2] == {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}
    assert b["id"] == "sb_01J"

    u = dn.secrets.unbind("sb_01J")
    assert seen[5][0] == "DELETE"
    assert u["revoked_at"] == "2026-07-29T01:00:00.000Z"


def test_secrets_update_sends_name():
    """A rename is reachable through the SDK, sync and async alike."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json={**SECRET, "name": "stripe-live"})

    dn = make_client(handler)
    s = dn.secrets.update("sec_01J", name="stripe-live", description="d")
    assert seen[0][0] == "PATCH"
    assert seen[0][2] == {"name": "stripe-live", "description": "d"}
    assert s["name"] == "stripe-live"

    async def main():
        async with make_async_client(handler) as adn:
            await adn.secrets.update("sec_01J", name="stripe-live", description="d")
    run(main())
    assert seen[1] == seen[0]


WARNING = ("the credential is revoked, but the host did not accept the updated egress policy — "
           "requests from this sandbox to that hostname will fail closed until the policy "
           "is re-applied")


def test_unbind_carries_the_warning_through():
    """The ONLY signal that a revoke left the sandbox's datapath failing closed.
    A projection that drops it turns a broken egress policy into a success."""
    warned = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
    assert warned.secrets.unbind("sb_01J")["warning"] == WARNING

    clean = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"}))
    assert "warning" not in clean.secrets.unbind("sb_01J")

    # An empty string is not a warning.
    blank = make_client(lambda req: httpx.Response(200, json={**BINDING, "warning": ""}))
    assert "warning" not in blank.secrets.unbind("sb_01J")

    # bind() shares the projection and simply never sees the field.
    bound = make_client(lambda req: httpx.Response(201, json=BINDING))
    assert "warning" not in bound.secrets.bind(sandbox_id="sbx_1", secret="a", env_name="A")


def test_async_unbind_carries_the_warning_too():
    """aio reuses _to_binding, so this pins the shared projection, not a copy."""
    async def main():
        handler = (lambda req: httpx.Response(
            200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
        async with make_async_client(handler) as adn:
            assert (await adn.secrets.unbind("sb_01J"))["warning"] == WARNING
    run(main())


def test_secrets_id_is_one_path_segment():
    seen = []

    def handler(req):
        # raw_path, not path: httpx's .path gives the DECODED form, which would
        # hide the very escaping this test exists to pin.
        seen.append(req.url.raw_path.decode())
        return httpx.Response(200, json=SECRET)

    make_client(handler).secrets.get("sec_x/../sandboxes")
    assert seen[0] == "/v1/secrets/sec_x%2F..%2Fsandboxes"


# ── bind(): alias / env_name, one field with two spellings ─────────────────

def test_secrets_bind_alias_and_env_name_equivalence():
    """env_name (positional, the original spelling) and alias (keyword) name
    the same field. Both must reach the wire, always equal, and a positional
    call — the shape that ships today — must still work unchanged."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)
    want = {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}

    dn.secrets.bind("sbx_1", "stripe", "STRIPE")           # positional, pre-alias call shape
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", alias="STRIPE")     # new keyword spelling
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="STRIPE")  # agreeing is fine
    assert seen[-1][2] == want


def test_secrets_bind_alias_conflict_and_required_refused_client_side():
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)

    with pytest.raises(PlatinumError) as ei:
        dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="OTHER")
    assert ei.value.code == "alias_conflict"

    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.bind("sbx_1", "stripe")
    assert ei2.value.code == "alias_required"

    # Both refusals are client-side — neither ever reached the transport.
    assert calls == []


def test_async_secrets_bind_alias_conflict():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content)))
            return httpx.Response(201, json=BINDING)

        async with make_async_client(handler) as adn:
            await adn.secrets.bind("sbx_1", "stripe", "STRIPE")
            assert seen[-1][2] == {"sandbox_id": "sbx_1", "secret": "stripe",
                                   "alias": "STRIPE", "env_name": "STRIPE"}
            with pytest.raises(PlatinumError) as ei:
                await adn.secrets.bind("sbx_1", "stripe", env_name="A", alias="B")
            assert ei.value.code == "alias_conflict"
    run(main())


# ── _to_binding / _to_sandbox_secrets projections ───────────────────────────

def test_to_binding_carries_both_alias_spellings_and_header():
    # only env_name on the wire -> alias falls back to it
    b1 = _to_binding({**BINDING, "header": "authorization"})
    assert b1["alias"] == "STRIPE" and b1["env_name"] == "STRIPE" and b1["header"] == "authorization"

    # only alias on the wire (a control plane that only knows the new spelling)
    b2 = _to_binding({"id": "sb_1", "alias": "OPENAI"})
    assert b2["alias"] == "OPENAI" and b2["env_name"] == "OPENAI"

    # neither -> both empty, never one populated and the other missing
    b3 = _to_binding({"id": "sb_1"})
    assert b3["alias"] == "" and b3["env_name"] == ""
    # no header on the wire -> None, not absent and not ""
    assert b3["header"] is None


SANDBOX_SECRETS_BODY = {
    "sandbox_id": "sbx_1", "epoch": 3, "leased_epoch": 3, "state": "armed",
    "implied_egress": {
        "domains": ["api.stripe.com"],
        "rules": {"api.stripe.com": ["authorization"]},
        "proxy": True,
    },
    "secrets": [{
        "binding_id": "sb_01J", "secret_id": "sec_01J", "secret_name": "stripe",
        "env_name": "STRIPE", "hosts": ["api.stripe.com"], "header": "authorization",
        "on_echo": "block", "gen": 1, "state": "armed",
    }],
}


def test_to_sandbox_secrets_projection():
    out = _to_sandbox_secrets(SANDBOX_SECRETS_BODY)
    assert out["sandbox_id"] == "sbx_1" and out["epoch"] == 3 and out["leased_epoch"] == 3
    assert out["state"] == "armed"
    assert out["implied_egress"] == {
        "domains": ["api.stripe.com"], "rules": {"api.stripe.com": ["authorization"]}, "proxy": True,
    }
    item = out["secrets"][0]
    # alias/env_name fall back to each other exactly like a binding does.
    assert item["alias"] == "STRIPE" and item["env_name"] == "STRIPE"
    assert item["header"] == "authorization" and item["hosts"] == ["api.stripe.com"]
    # policy_blocked/warning are ABSENT, not padded to []/"" — a caller must be
    # able to check `"policy_blocked" in result` rather than a falsy value.
    assert "policy_blocked" not in out and "warning" not in out

    blocked = _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "unavailable",
                                   "policy_blocked": ["proxy_required"], "warning": "w"})
    assert blocked["policy_blocked"] == ["proxy_required"] and blocked["warning"] == "w"
    assert blocked["state"] == "unavailable"

    # an unrecognized state string never leaks through as-is
    assert _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "bogus"})["state"] == "unavailable"

    # garbage input never raises — same defensive-default rule as _to_secret
    assert _to_sandbox_secrets(None)["secrets"] == []
    assert _to_sandbox_secrets(None)["state"] == "unavailable"


# ── sandbox-scoped secrets: sbx.secrets.{list,set,detach} ──────────────────

def test_sandbox_secrets_list_hits_the_right_route():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    got = Sandbox(dn, "sbx_1").secrets.list()
    assert seen[0] == ("GET", "/v1/sandboxes/sbx_1/secrets")
    assert got["sandbox_id"] == "sbx_1" and got["secrets"][0]["alias"] == "STRIPE"


def test_sandbox_secrets_set_serializes_entries_and_hits_put():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.secrets.set(["stripe-live",
                    {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
                    {"secret_id": "sec_02K"}])
    assert seen[0][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
    assert seen[0][2] == {"secrets": [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]}
    # set([]) is a real request that detaches everything, not a no-op skip.
    sbx.secrets.set([])
    assert seen[1][2] == {"secrets": []}


def test_sandbox_secrets_detach_quotes_the_alias():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.raw_path.decode()))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    Sandbox(dn, "sbx_1").secrets.detach("weird/../alias")
    assert seen[0] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/weird%2F..%2Falias")


def test_async_sandbox_secrets_mirror_sync_routes():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

        async with make_async_client(handler) as adn:
            from platinum.aio import AsyncSandbox
            sbx = AsyncSandbox(adn, "sbx_1")
            got = await sbx.secrets.list()
            assert seen[-1][:2] == ("GET", "/v1/sandboxes/sbx_1/secrets")
            assert got["secrets"][0]["env_name"] == "STRIPE"

            await sbx.secrets.set(["stripe-live"])
            assert seen[-1][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
            assert seen[-1][2] == {"secrets": ["stripe-live"]}

            await sbx.secrets.detach("stripe-live")
            assert seen[-1][:2] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/stripe-live")
    run(main())


# ── sandboxes.create(secrets=...) ───────────────────────────────────────────

def test_create_secrets_param_reaches_the_body_serialized():
    """The kwarg whitelist in create() builds `body` key by key — a new kwarg
    not added there is silently dropped. This pins that `secrets=` survives,
    serialized through the same normalizer PUT /:id/secrets uses."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

    dn = make_client(handler)
    dn.sandboxes.create(template="pt-base", secrets=[
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret_id": "sec_02K", "name": "ignored-once-secret_id-is-present"},
    ])
    assert bodies[0]["secrets"] == [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]

    # omitted entirely when not given — never a stray `"secrets": null`.
    dn.sandboxes.create(template="pt-base")
    assert "secrets" not in bodies[1]


def test_async_create_secrets_param_reaches_the_body():
    async def main():
        bodies = []

        def handler(req):
            bodies.append(json.loads(req.content))
            return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

        async with make_async_client(handler) as adn:
            await adn.sandboxes.create(template="pt-base", secrets=["stripe-live"])
            assert bodies[0]["secrets"] == ["stripe-live"]
    run(main())


POISON = {
    "value": "sk_live_LEAKED", "secret_value": "sk_live_LEAKED", "plaintext": "sk_live_LEAKED",
    "placeholder": "pt_secret_0123456789ABCDEFGHJKMNPQRS",
    "value_enc": {"v": 2, "c": "sk_live_LEAKED"},
}


def _poison_handler(req):
    if req.url.path == "/v1/secrets" and req.method == "GET":
        return httpx.Response(200, json={"rows": [{**SECRET, **POISON}], "next_cursor": None})
    if req.url.path.startswith("/v1/secrets/bindings"):
        return httpx.Response(200, json={**BINDING, **POISON})
    if req.url.path.startswith("/v1/sandboxes/") and "/secrets" in req.url.path:
        # GET/PUT/DELETE /:id/secrets — same guarantee, one level down.
        return httpx.Response(200, json={
            **SANDBOX_SECRETS_BODY, **POISON,
            "secrets": [{**SANDBOX_SECRETS_BODY["secrets"][0], **POISON}],
        })
    if req.method == "GET":
        return httpx.Response(200, json={**SECRET, **POISON,
                                         "bindings": [{**BINDING, **POISON}]})
    return httpx.Response(200, json={**SECRET, **POISON})


def _assert_no_value(results):
    for r in results:
        dump = json.dumps(r)
        assert "sk_live_LEAKED" not in dump
        assert "pt_secret_" not in dump
        for k in ("value", "secret_value", "plaintext", "placeholder", "value_enc"):
            assert k not in r


def test_no_sync_method_returns_a_value_even_if_the_api_sends_one():
    """The product guarantee, pinned at the client boundary. Any new secrets
    method must be added here."""
    dn = make_client(_poison_handler)
    _assert_no_value([
        dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
        dn.secrets.list(),
        dn.secrets.get("sec_01J"),
        dn.secrets.update("sec_01J", description="d"),
        dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
        dn.secrets.delete("sec_01J"),
        dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
        dn.secrets.unbind("sb_01J"),
        Sandbox(dn, "sbx_1").secrets.list(),
        Sandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
        Sandbox(dn, "sbx_1").secrets.detach("stripe-live"),
    ])


def test_no_async_method_returns_a_value_either():
    async def main():
        async with make_async_client(_poison_handler) as dn:
            _assert_no_value([
                await dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
                await dn.secrets.list(),
                await dn.secrets.get("sec_01J"),
                await dn.secrets.update("sec_01J", description="d"),
                await dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
                await dn.secrets.delete("sec_01J"),
                await dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
                await dn.secrets.unbind("sb_01J"),
                await AsyncSandbox(dn, "sbx_1").secrets.list(),
                await AsyncSandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
                await AsyncSandbox(dn, "sbx_1").secrets.detach("stripe-live"),
            ])
    run(main())


def test_async_secrets_mirror_the_sync_bodies():
    """Same route, same body, awaited — the mirror rule, checked not assumed."""
    sync_seen, async_seen = [], []

    def rec(sink):
        def handler(req):
            sink.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SECRET)
        return handler

    dn = make_client(rec(sync_seen))
    dn.secrets.create("stripe", "v", allow=["api.stripe.com"], headers=["authorization"],
                      description="d", on_echo="redact")
    dn.secrets.rotate("sec_01J", "v2")

    async def main():
        async with make_async_client(rec(async_seen)) as adn:
            await adn.secrets.create("stripe", "v", allow=["api.stripe.com"],
                                     headers=["authorization"], description="d", on_echo="redact")
            await adn.secrets.rotate("sec_01J", "v2")
    run(main())

    assert sync_seen == async_seen


# ── managed processes ──────────────────────────────────────────────────────

HANDLE = "p_00112233aabbccdd"
PROC_ROUTE = f"/v1/sandboxes/sbx_1/processes/{HANDLE}"

# One registry record, as GET /processes returns it.
RECORD = {"handle": HANDLE, "pid": 142, "cmd": ["python", "-m", "http.server"],
          "started_at": 1754650000, "running": True, "exit_code": 0, "exited_at": 0,
          "pty": False, "timed_out": False, "stdout_len": 4096, "stderr_len": 0}


def sse(*frames):
    """Encode (event, payload) pairs the way the control plane emits them."""
    return b"".join(f"event: {e}\ndata: {json.dumps(p)}\n\n".encode() for e, p in frames)


def proc_client(handler):
    return Sandbox(make_client(handler), "sbx_1").process


def test_process_start_never_sends_a_none():
    """The null-serialization trap: an unset optional must be ABSENT, not null.
    The API validates these with schemas that reject an explicit null, so a
    stray None here 400s a call the caller made correctly."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(201, json={"handle": HANDLE, "pid": 142, "pty": False})

    proc = proc_client(handler)
    proc.start(["sleep", "60"])
    assert bodies[0] == {"cmd": ["sleep", "60"]}

    proc.start("sleep 60", cwd="/workspace", env={"FOO": "bar"}, pty=True,
               cols=120, rows=40, timeout_ms=0)
    assert bodies[1] == {"cmd": "sleep 60", "cwd": "/workspace", "env": {"FOO": "bar"},
                         "pty": True, "cols": 120, "rows": 40, "timeout_ms": 0}
    assert all(None not in b.values() for b in bodies)


def test_process_start_returns_a_live_handle():
    """The create reply carries only handle/pid/pty. A fresh process must still
    read as running (`if not p.running` was true for every process ever started
    before that default), and `cmd` must be the argv the GUEST will run — the
    API wraps a plain string in `sh -c`, so the handle says so too."""
    dn = make_client(lambda req: httpx.Response(
        201, json={"handle": HANDLE, "pid": 142, "pty": True}))
    p = Sandbox(dn, "sbx_1").process.start("echo hi && ls", pty=True)
    assert isinstance(p, Process)
    assert (p.handle, p.pid, p.pty, p.running) == (HANDLE, 142, True, True)
    assert p.cmd == ["sh", "-c", "echo hi && ls"]
    # exit_code is meaningless while running — None, not the guest's placeholder 0.
    assert p.exit_code is None


def test_process_list_and_get_routes_and_exit_code():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        if req.url.path.endswith(HANDLE):
            return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 3,
                                             "exited_at": 1754650009})
        return httpx.Response(200, json={"procs": [RECORD]})

    proc = proc_client(handler)
    procs = proc.list()
    assert [p.handle for p in procs] == [HANDLE]
    assert procs[0].running and procs[0].exit_code is None
    assert procs[0].cmd == ["python", "-m", "http.server"]

    one = proc.get(HANDLE)
    assert (one.running, one.exit_code, one.exited_at) == (False, 3, 1754650009)
    assert seen == [("GET", "/v1/sandboxes/sbx_1/processes"), ("GET", PROC_ROUTE)]


def test_process_logs_offsets_and_binary():
    """Offsets are passed through untouched and base64 comes back as exact
    bytes — the legacy exec path mangles non-UTF-8 into U+FFFD, which is the
    whole reason this encoding exists."""
    seen = []
    raw = b"\xff\xfe\x00binary"

    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={
            "handle": HANDLE, "stdout": base64.b64encode(raw).decode(), "stderr": "",
            "encoding": "base64", "stdout_offset": 4096, "stderr_offset": 0,
            "stdout_dropped": 7, "stderr_dropped": 0, "running": True, "exit_code": 0})

    p = Process(make_client(handler), "sbx_1", RECORD)
    logs = p.logs(stdout_offset=100, stderr_offset=5, limit=1024, encoding="base64")
    assert isinstance(logs, ProcessLogs)
    assert seen[0] == {"stdout_offset": "100", "stderr_offset": "5",
                       "limit": "1024", "encoding": "base64"}
    assert logs.stdout == raw and logs.stderr == b""
    assert logs.stdout_offset == 4096
    # a HOLE, not a statistic: the caller has to be able to see it
    assert logs.stdout_dropped == 7
    assert logs.running and logs.exit_code is None


def test_process_logs_text_is_str_and_limit_is_omitted_when_unset():
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={
            "stdout": "hello\n", "stderr": "warn\n", "encoding": "utf8",
            "stdout_offset": 6, "stderr_offset": 5, "stdout_dropped": 0,
            "stderr_dropped": 0, "running": False, "drained": True,
            "exit_code": 0, "timed_out": True})

    logs = Process(make_client(handler), "sbx_1", RECORD).logs()
    assert "limit" not in seen[0]
    assert logs.stdout == "hello\n" and logs.stderr == "warn\n"
    assert logs.exit_code == 0 and logs.timed_out is True and logs.drained is True


def test_process_stdin_text_vs_bytes_and_close():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"written": 4, "closed": False})

    p = Process(make_client(handler), "sbx_1", RECORD)
    assert p.stdin("yes\n") == 4
    assert bodies[0] == {"data": "yes\n", "encoding": "utf8", "close": False}
    # bytes go base64 — a tarball or a PTY control byte is not valid UTF-8 and
    # the text path would corrupt it
    p.stdin(b"\x03", close=True)
    assert bodies[1] == {"data": base64.b64encode(b"\x03").decode(),
                         "encoding": "base64", "close": True}
    p.close_stdin()
    assert bodies[2] == {"data": "", "encoding": "base64", "close": True}


def test_process_signal_group_is_omitted_unless_asked():
    """group defaults to true IN THE GUEST — sending nothing keeps that single
    source of truth, and signalling only the direct child would leave a shell's
    real work running and reparented to PID 1."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"ok": True, "signal": 15})

    p = Process(make_client(handler), "sbx_1", RECORD)
    p.signal("SIGTERM")
    assert bodies[0] == {"signal": "SIGTERM"}
    p.signal(9, group=False)
    assert bodies[1] == {"signal": 9, "group": False}


def test_process_kill_and_resize_routes():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"ok": True})

    p = Process(make_client(handler), "sbx_1", RECORD)
    p.resize(120, 40)
    p.kill()
    assert seen == [("POST", f"{PROC_ROUTE}/resize", {"cols": 120, "rows": 40}),
                    ("DELETE", PROC_ROUTE, None)]


def test_process_wait_slices_the_server_side_wait():
    """A single HTTP wait is capped at 55s; a longer budget is spent as
    consecutive waits rather than dying at the 60s edge."""
    waits = []

    def handler(req):
        waits.append(req.url.params["wait_ms"])
        if len(waits) < 2:
            return httpx.Response(200, json={**RECORD, "wait_timed_out": True})
        return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 0,
                                         "wait_timed_out": False})

    p = Process(make_client(handler), "sbx_1", RECORD).wait(timeout_ms=600_000)
    assert waits[0] == "55000"
    assert p.running is False and p.exit_code == 0 and p.wait_timed_out is False


def test_process_wait_timeout_leaves_it_running():
    dn = make_client(lambda req: httpx.Response(200, json={**RECORD, "wait_timed_out": True}))
    p = Process(dn, "sbx_1", RECORD)
    with pytest.raises(PlatinumTimeoutError) as ei:
        p.wait(timeout_ms=0)
    assert ei.value.code == "process_wait_timeout"
    assert "NOT killed" in str(ei.value)
    assert p.running is True


# ── a signal death vs a deliberate exit(143) ───────────────────────────────
#
# The guest reports a signal death as BOTH exit_code 128+N and an explicit
# `signal: N`, and the SDK used to drop the second half — the half that carries
# the answer, because 128+N is ambiguous: a SIGTERMed process and one that
# called exit(143) report the identical code.

SIGTERMED = {**RECORD, "running": False, "exit_code": 143, "signal": 15,
             "exited_at": 1754650009}
CHOSE_143 = {**RECORD, "running": False, "exit_code": 143, "exited_at": 1754650009}


def test_process_record_surfaces_the_signal_that_killed_it():
    p = Process(make_client(lambda req: httpx.Response(200, json=SIGTERMED)),
                "sbx_1", RECORD).refresh()
    assert p.exit_code == 143 and p.exit_signal == 15
    # the repr says "killed", because "exited(143)" is the ambiguous half
    assert "signal 15" in repr(p)


def test_process_normal_exit_carries_no_signal():
    p = Process(make_client(lambda req: httpx.Response(
        200, json={**RECORD, "running": False, "exit_code": 0})), "sbx_1", RECORD).refresh()
    # None, not 0: nothing can be killed by signal 0, so a zero here would make
    # `exit_signal is not None` true for every clean exit there has ever been.
    assert p.exit_code == 0 and p.exit_signal is None


def test_process_exit_143_is_distinguishable_from_a_sigterm():
    killed = Process(make_client(lambda req: httpx.Response(200, json=SIGTERMED)),
                     "sbx_1", RECORD).refresh()
    chose = Process(make_client(lambda req: httpx.Response(200, json=CHOSE_143)),
                    "sbx_1", RECORD).refresh()
    # identical codes — only exit_signal separates the two deaths
    assert killed.exit_code == chose.exit_code == 143
    assert killed.exit_signal == 15 and chose.exit_signal is None


def test_process_refresh_clears_a_stale_signal():
    """A handle that was killed and is then looked at again after a record that
    says otherwise must not keep reporting the kill."""
    records = [SIGTERMED, {**RECORD, "running": False, "exit_code": 0}]
    p = Process(make_client(lambda req: httpx.Response(200, json=records.pop(0))),
                "sbx_1", RECORD)
    assert p.refresh().exit_signal == 15
    assert p.refresh().exit_signal is None


def test_process_logs_carry_the_signal():
    logs = Process(make_client(lambda req: httpx.Response(200, json={
        "stdout": "bye\n", "stderr": "", "encoding": "utf8", "stdout_offset": 4,
        "stderr_offset": 0, "stdout_dropped": 0, "stderr_dropped": 0,
        "running": False, "exit_code": 143, "signal": 15})), "sbx_1", RECORD).logs()
    assert logs.exit_code == 143 and logs.exit_signal == 15


def test_process_stream_exit_event_carries_the_signal():
    def killed(req):
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 143, "signal": 15,
                      "stdout_offset": 0, "stderr_offset": 0})))

    def chose(req):
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 143,
                      "stdout_offset": 0, "stderr_offset": 0})))

    ev = list(Process(make_client(killed), "sbx_1", RECORD).stream())[-1]
    assert (ev.type, ev.exit_code, ev.exit_signal) == ("exit", 143, 15)
    ev2 = list(Process(make_client(chose), "sbx_1", RECORD).stream())[-1]
    assert (ev2.type, ev2.exit_code, ev2.exit_signal) == ("exit", 143, None)


def test_async_process_reports_the_signal_identically():
    """aio is a mirror, not a re-implementation — the record projection and the
    stream decision table are shared, and this is the assertion that says so."""
    async def main():
        def handler(req):
            if req.url.path.endswith("/stream"):
                return httpx.Response(200, content=sse(
                    ("exit", {"type": "exit", "exit_code": 143, "signal": 15,
                              "stdout_offset": 0, "stderr_offset": 0})))
            return httpx.Response(200, json=SIGTERMED)

        async with make_async_client(handler) as adn:
            p = await AsyncProcess(adn, "sbx_1", RECORD).refresh()
            evs = [e async for e in p.stream()]
        return p, evs

    p, evs = run(main())
    assert (p.exit_code, p.exit_signal) == (143, 15)
    assert "signal 15" in repr(p)
    assert (evs[-1].exit_code, evs[-1].exit_signal) == (143, 15)


def test_process_stream_yields_chunks_then_exit():
    body = sse(("stdout", {"type": "stdout", "data": "hi\n", "encoding": "utf8", "offset": 3}),
               ("stderr", {"type": "stderr", "data": "e\n", "encoding": "utf8", "offset": 2}),
               ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 3, "stderr_offset": 2}))
    dn = make_client(lambda req: httpx.Response(200, content=b": keepalive\n\n" + body))
    evs = list(Process(dn, "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["stdout", "stderr", "exit"]
    assert isinstance(evs[0], ProcessEvent) and evs[0].data == "hi\n" and evs[0].offset == 3
    assert evs[2].exit_code == 0
    # the keepalive comment is not an event the caller has to filter out
    assert all(e.type != "message" for e in evs)


def test_process_stream_resumes_from_the_last_offset():
    """A dropped connection must cost nothing: the next request starts at the
    last absolute offset seen, so no byte is replayed and none is lost."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            # output, then the connection ends WITHOUT a terminal event
            return httpx.Response(200, content=sse(
                ("stdout", {"type": "stdout", "data": "part1", "encoding": "utf8", "offset": 5})))
        return httpx.Response(200, content=sse(
            ("stdout", {"type": "stdout", "data": "part2", "encoding": "utf8", "offset": 10}),
            ("exit", {"type": "exit", "exit_code": 0})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(stderr_offset=2))
    assert [e.data for e in evs if e.type == "stdout"] == ["part1", "part2"]
    assert params[0]["stdout_offset"] == "0" and params[0]["stderr_offset"] == "2"
    assert params[1]["stdout_offset"] == "5" and params[1]["stderr_offset"] == "2"


def test_process_stream_surfaces_dropped_bytes():
    body = sse(("stdout", {"type": "stdout", "data": "tail", "encoding": "utf8",
                           "offset": 900, "dropped": 42}),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = list(Process(dn, "sbx_1", RECORD).stream())
    assert evs[0].dropped == 42


def test_process_stream_binary_chunks_are_bytes():
    body = sse(("stdout", {"type": "stdout", "data": base64.b64encode(b"\xff\x00").decode(),
                           "encoding": "base64", "offset": 2}),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = list(Process(dn, "sbx_1", RECORD).stream(encoding="base64"))
    assert evs[0].data == b"\xff\x00"


# ── stream()/logs(): text is decoded HERE, never on the wire ───────────────
#
# "ab😀cd" with the emoji's four bytes cut down the middle. The control plane
# calls Buffer.toString('utf8') on whatever it holds at that instant — one
# ~100ms poll, or one 64 KiB window — so a character straddling that boundary
# used to be decoded in halves and delivered as U+FFFD, with the bytes gone
# before the JSON was written. Nothing downstream could undo it.
SPLIT_WHOLE = "ab😀cd"
SPLIT_A = SPLIT_WHOLE.encode()[:4]   # b'ab\xf0\x9f' — ends mid-character
SPLIT_B = SPLIT_WHOLE.encode()[4:]   # b'\x98\x80cd' — begins mid-character


def out_frame(data: bytes, offset: int, dropped: int = 0):
    """One stdout SSE frame as the API sends it now: base64, absolute offset."""
    return ("stdout", {"type": "stdout", "data": base64.b64encode(data).decode(),
                       "encoding": "base64", "offset": offset, "dropped": dropped})


def cap_frame(stdout_offset: int, stderr_offset: int = 0):
    """The server's per-connection duration cap. NOT the end of the process."""
    return ("end", {"type": "end", "reason": "max_duration",
                    "stdout_offset": stdout_offset, "stderr_offset": stderr_offset})


def test_process_stream_and_logs_always_ask_for_base64():
    """Asking the API for text hands the UTF-8 decode to the layer that cuts the
    buffer, which is the whole defect. The wire is base64 whatever the caller
    asked to be HANDED — the default is still `str`."""
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        if req.url.path.endswith("/stream"):
            return httpx.Response(200, content=sse(("exit", {"type": "exit", "exit_code": 0})))
        return httpx.Response(200, json={
            "stdout": base64.b64encode("héllo".encode()).decode(), "stderr": "",
            "encoding": "base64", "stdout_offset": 6, "stderr_offset": 0,
            "stdout_dropped": 0, "stderr_dropped": 0, "running": False, "exit_code": 0})

    p = Process(make_client(handler), "sbx_1", RECORD)
    logs = p.logs()          # default encoding="utf8"
    list(p.stream())         # default encoding="utf8"
    assert [s["encoding"] for s in seen] == ["base64", "base64"]
    assert logs.stdout == "héllo" and isinstance(logs.stdout, str)
    # `encoding` describes what the CALLER is holding, not what crossed the wire
    assert logs.encoding == "utf8"
    assert p.logs(encoding="base64").stdout == "héllo".encode()


def test_process_stream_reassembles_a_character_split_across_chunks():
    """The defect, and the fix. Chunk one ends mid-emoji: its trailing bytes are
    HELD until chunk two completes them, instead of each half being decoded on
    its own into replacement characters."""
    body = sse(out_frame(SPLIT_A, 4), out_frame(SPLIT_B, 8),
               ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 8, "stderr_offset": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = [e for e in Process(dn, "sbx_1", RECORD).stream() if e.type == "stdout"]
    assert all(isinstance(e.data, str) for e in evs)
    assert "".join(e.data for e in evs) == SPLIT_WHOLE
    # the partial is held, not guessed at: the emoji lands in the chunk that
    # finished it, and the offsets are untouched either way
    assert [e.data for e in evs] == ["ab", "😀cd"]
    assert [e.offset for e in evs] == [4, 8]
    # …and what the old per-chunk decode produced, for contrast — irrecoverably
    old = SPLIT_A.decode("utf-8", "replace") + SPLIT_B.decode("utf-8", "replace")
    assert "�" in old and old != SPLIT_WHOLE


def test_process_stream_carries_the_decoder_across_a_reconnect():
    """A resume asks for exactly the next byte, so a character split over the
    SEAM of a dropped connection reassembles too — the decoder is per stream and
    outlives the connection."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            # ends mid-character AND without a terminal event (a proxy hang-up)
            return httpx.Response(200, content=sse(out_frame(SPLIT_A, 4)))
        return httpx.Response(200, content=sse(
            out_frame(SPLIT_B, 8), ("exit", {"type": "exit", "exit_code": 0})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == SPLIT_WHOLE
    assert params[1]["stdout_offset"] == "4"      # no rewind, no duplicate


def test_process_stream_resets_the_decoder_across_a_hole():
    """`dropped` means the bytes that would have completed the held character
    were evicted. Gluing the far side of a hole onto them would invent a
    character that never existed, so the decoder starts over."""
    body = sse(out_frame(SPLIT_A, 4),
               out_frame("x😀".encode(), 900, dropped=42),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = [e for e in Process(dn, "sbx_1", RECORD).stream() if e.type == "stdout"]
    assert evs[0].data == "ab"
    assert evs[1].data == "x😀" and evs[1].dropped == 42


# ── stream(): the server's duration cap is a CONNECTION ending ─────────────


def test_process_stream_continues_past_the_servers_duration_cap():
    """The defect: the CP closes every stream at its ~30 min cap with an `end`
    frame, and yielding it and returning truncated any longer tail — silently,
    with no error anywhere and a `running` process still writing. The cap is a
    connection ending, so the loop reopens at the offsets the frame carries."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            return httpx.Response(200, content=sse(out_frame(b"first", 5), cap_frame(5, 2)))
        return httpx.Response(200, content=sse(
            out_frame(b"second", 11),
            ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 11, "stderr_offset": 2})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(stderr_offset=2))
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == "firstsecond"
    # announced rather than silent — an invisible reconnect makes a hole in a
    # log indistinguishable from a quiet process — and it cost no budget
    assert evs[1].reason == "max_duration" and evs[1].attempt == 0
    assert (evs[1].stdout_offset, evs[1].stderr_offset) == (5, 2)
    # resumed from the `end` frame's own offsets: nothing replayed, nothing lost
    assert params[1]["stdout_offset"] == "5" and params[1]["stderr_offset"] == "2"
    assert evs[-1].exit_code == 0


def test_process_stream_cap_never_spends_the_reconnect_budget():
    """A stream that lives for hours crosses the cap dozens of times. If a
    crossing cost an attempt, the budget would end the tail long before the
    build did — proven here with NO budget at all."""
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        if len(seen) <= 3:
            return httpx.Response(200, content=sse(out_frame(b"x", len(seen)),
                                                   cap_frame(len(seen))))
        return httpx.Response(200, content=sse(("exit", {"type": "exit", "exit_code": 7})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert [e.type for e in evs].count("reconnect") == 3
    assert all(e.attempt == 0 for e in evs if e.type == "reconnect")
    assert evs[-1].type == "exit" and evs[-1].exit_code == 7
    # every reconnect starts at the byte after the last one delivered
    assert [s["stdout_offset"] for s in seen] == ["0", "1", "2", "3"]


def test_process_stream_does_not_spin_on_an_instant_empty_cap():
    """A continuation that costs no budget is only safe because a real cap
    arrives after minutes. An `end` that comes back instantly and empty is
    something upstream closing us, and trusting it would be an unthrottled
    request loop that never gives up — so that one IS charged."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(cap_frame(0)))

    with pytest.raises(PlatinumConnectionError):
        list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert len(calls) == 1


def test_process_stream_exit_ends_the_iterator_at_once():
    """`exit` is the only terminal event: the process is gone and its buffers
    were drained. Nothing after it is read and no connection is reopened."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 3, "stdout_offset": 9, "stderr_offset": 0}),
            out_frame(b"never", 14)))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["exit"] and evs[0].exit_code == 3
    assert len(calls) == 1


def test_process_stream_stops_when_the_caller_stops():
    """Breaking out of the loop closes the connection on the way out. An
    abandoned stream is a poll against the guest every 100ms for as long as the
    process lives, and a cap-driven reconnect must not outlive its reader."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(out_frame(b"hi", 2), cap_frame(2)))

    it = Process(make_client(handler), "sbx_1", RECORD).stream()
    assert next(it).type == "stdout"
    it.close()                       # exactly what `break` does to a generator
    assert len(calls) == 1
    with pytest.raises(StopIteration):
        next(it)


def test_async_process_stream_mirrors_the_decoder_and_the_cap():
    """Both fixes, on the async client — which is a separate loop and could
    quietly have kept either defect. The character here is split across the CAP
    seam, so this pins both at once."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            return httpx.Response(200, content=sse(out_frame(SPLIT_A, 4), cap_frame(4)))
        return httpx.Response(200, content=sse(
            out_frame(SPLIT_B, 8), ("exit", {"type": "exit", "exit_code": 0})))

    async def main():
        async with make_async_client(handler) as dn:
            return [e async for e in AsyncProcess(dn, "sbx_1", RECORD).stream()]

    evs = run(main())
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == SPLIT_WHOLE
    assert [s["encoding"] for s in params] == ["base64", "base64"]
    assert params[1]["stdout_offset"] == "4"
    assert evs[1].reason == "max_duration" and evs[1].attempt == 0


def test_async_process_stream_stops_when_the_caller_stops():
    """`aclose()` — what `break` inside `async for` does — ends it there."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(out_frame(b"hi", 2), cap_frame(2)))

    async def main():
        async with make_async_client(handler) as dn:
            it = AsyncProcess(dn, "sbx_1", RECORD).stream()
            first = await it.__anext__()
            await it.aclose()
            return first

    assert run(main()).type == "stdout"
    assert len(calls) == 1


def test_process_stream_raises_the_servers_error_frame():
    """The control plane's `error` frame comes after it retried the guest
    itself: raised at once (`process_stream_error`), as in the TS SDK, never
    retried and never a quiet end."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(
            ("error", {"type": "error", "error": "lost contact with the in-VM agent"})))

    with pytest.raises(PlatinumError) as ei:
        list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=5))
    assert ei.value.code == "process_stream_error"
    assert "lost contact" in str(ei.value)
    assert len(calls) == 1


def test_process_stream_gives_up_after_the_reconnect_budget():
    """A stream that keeps dropping empty raises once the budget is spent."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse())

    with pytest.raises(PlatinumConnectionError) as ei:
        list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert "kept dropping" in str(ei.value)
    assert len(calls) == 1


def test_process_stream_does_not_retry_a_4xx():
    """An agent too old for managed processes (409) or a stopped sandbox is a
    verdict, not a blip — retrying it just multiplies the same error."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(409, json={"error": "in-VM agent predates managed processes",
                                         "code": "managed_procs_unsupported"})

    with pytest.raises(ConflictError) as ei:
        list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert ei.value.code == "managed_procs_unsupported"
    assert len(calls) == 1


def test_async_processes_mirror_the_sync_routes_and_bodies():
    """Same routes, same bodies, awaited — checked, not assumed."""
    sync_seen, async_seen = [], []

    def rec(sink):
        def handler(req):
            params = dict(req.url.params)
            # wait() spends its budget as slices of the REMAINING time, so the
            # exact value counts wall-clock microseconds and would differ
            # between the two runs for reasons that have nothing to do with
            # mirroring. Its slicing is pinned by its own test above.
            if "wait_ms" in params:
                params["wait_ms"] = "<remaining>"
            sink.append((req.method, req.url.path, params,
                         json.loads(req.content) if req.content else None))
            if req.url.path.endswith("/stream"):
                return httpx.Response(200, content=sse(
                    ("stdout", {"type": "stdout", "data": "x", "encoding": "utf8", "offset": 1}),
                    ("exit", {"type": "exit", "exit_code": 0})))
            if req.method == "POST" and req.url.path.endswith("/processes"):
                return httpx.Response(201, json={"handle": HANDLE, "pid": 142, "pty": False})
            if req.url.path.endswith("/processes"):
                return httpx.Response(200, json={"procs": [RECORD]})
            if req.url.path.endswith("/logs"):
                return httpx.Response(200, json={
                    "stdout": "o", "stderr": "", "encoding": "utf8", "stdout_offset": 1,
                    "stderr_offset": 0, "stdout_dropped": 0, "stderr_dropped": 0,
                    "running": False, "exit_code": 0})
            if req.url.path.endswith("/stdin"):
                return httpx.Response(200, json={"written": 1, "closed": False})
            return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 0})
        return handler

    def drive_sync():
        sbx = Sandbox(make_client(rec(sync_seen)), "sbx_1")
        p = sbx.process.start(["sleep", "60"], cwd="/workspace", timeout_ms=1000)
        sbx.process.list()
        sbx.process.get(HANDLE)
        p.logs(stdout_offset=1)
        list(p.stream())
        p.stdin("y")
        p.signal("SIGTERM")
        p.resize(80, 24)
        p.refresh()
        p.wait(timeout_ms=1000)
        p.kill()

    async def drive_async():
        async with make_async_client(rec(async_seen)) as adn:
            sbx = AsyncSandbox(adn, "sbx_1")
            p = await sbx.process.start(["sleep", "60"], cwd="/workspace", timeout_ms=1000)
            await sbx.process.list()
            await sbx.process.get(HANDLE)
            await p.logs(stdout_offset=1)
            [e async for e in p.stream()]
            await p.stdin("y")
            await p.signal("SIGTERM")
            await p.resize(80, 24)
            await p.refresh()
            await p.wait(timeout_ms=1000)
            await p.kill()

    drive_sync()
    run(drive_async())
    assert sync_seen == async_seen


def test_async_process_handle_mirrors_the_sync_one():
    """The two Process handles are not reachable from the client without a live
    API, so the reflection gates below never walk them. This is their mirror
    check: same public members, same signatures, and awaitable on the async
    side — a plain `def` twin would break every caller that awaits it."""
    sync_p = Process(Platinum(token="x", api_url="http://127.0.0.1:1"), "sbx_1", RECORD)
    async_p = AsyncProcess(AsyncPlatinum(token="x", api_url="http://127.0.0.1:1"), "sbx_1", RECORD)
    gaps = []
    for name in _public_members(sync_p):
        sync_value = getattr(sync_p, name)
        if not hasattr(async_p, name):
            gaps.append(f"missing: Process.{name}")
            continue
        async_value = getattr(async_p, name)
        if not callable(sync_value):
            continue
        if not (inspect.iscoroutinefunction(async_value) or inspect.isasyncgenfunction(async_value)):
            gaps.append(f"AsyncProcess.{name} cannot be awaited")
            continue
        if inspect.signature(sync_value).parameters != inspect.signature(async_value).parameters:
            gaps.append(f"AsyncProcess.{name} signature differs")
    assert not gaps, gaps
    # generator on one side, async generator on the other — same op, both usable
    assert inspect.isgeneratorfunction(sync_p.stream)
    assert inspect.isasyncgenfunction(async_p.stream)


# Sync members whose async twin is spelled differently. Mapped rather than
# exempted, so the twin still has to exist: httpx names the coroutine teardown
# `aclose()` and the async client follows that convention.
_ASYNC_NAME_OVERRIDES = {"close": "aclose"}

# Sync members with genuinely NO async form, keyed by full dotted path so an
# exemption can never leak to a same-named member on another sub-client. Every
# entry must carry the reason it cannot be mirrored. Empty is the goal —
# anything parked here is a real hole in platinum.aio, not a naming quirk.
_ASYNC_SURFACE_EXEMPT: dict[str, str] = {}

# Same idea one level down: a PARAMETER of a mirrored method that the async
# twin legitimately does not take, or takes with a different default. Keyed
# "dotted.path(param)". Currently empty, and that is the honest state — every
# twin pair takes identical arguments. An async-only knob (a timeout the sync
# call has no use for, say) does NOT belong here: the walk is one-directional
# and never looks at parameters only the async side has.
_ASYNC_PARAM_EXEMPT: dict[str, str] = {}

# Twins that mirror the name AND the signature but are a plain `def` on the
# async client. That still breaks every caller that awaits them, so it is a gap
# by default; the entries here are the members that legitimately issue no
# request and so have nothing to await on either side.
_ASYNC_SYNC_TWIN_OK = {
    "sandbox.exposed_url": "reads the handle's own state — makes no request",
    "sandbox.volumes.get": "builds a mount handle — makes no request",
    "client.volumes.list": "returns a listing that is awaitable (first page) and async-iterable (every volume)",
    "client.volumes.temp": "returns an object that is awaitable and an async context manager (`async with dn.volumes.temp()`)",
}


def _public_members(obj):
    return [n for n in dir(obj) if not n.startswith("_")]


def _is_sub_client(value):
    """Our own sub-client objects (.sandboxes, .files, .secrets, …) — the thing
    worth recursing into. Bound methods and plain str/list/None attributes are
    leaves, and a sub-client merely resolving on both sides says nothing about
    the methods hanging off it."""
    return not callable(value) and type(value).__module__.split(".")[0] == "platinum"


def _async_surface_gaps(sync_obj, async_obj, path):
    """Public members of ``sync_obj`` that ``async_obj`` does not have, walked
    recursively into sub-clients (.sandboxes, .files, .secrets, …) — that is
    where most of the surface lives and where drift actually happens."""
    gaps = []
    for name in _public_members(sync_obj):
        full = f"{path}.{name}"
        if full in _ASYNC_SURFACE_EXEMPT:
            continue
        twin = _ASYNC_NAME_OVERRIDES.get(name, name)
        if not hasattr(async_obj, twin):
            gaps.append(full)
            continue
        value = getattr(sync_obj, name)
        if _is_sub_client(value):
            gaps += _async_surface_gaps(value, getattr(async_obj, twin), full)
    return gaps


def _async_signature_gaps(sync_obj, async_obj, path):
    """Twin pairs whose async signature does not accept everything the sync one
    does — the same walk, one level deeper than existence.

    Existence is not parity: sandboxes.list mirrored by NAME for a release
    while silently dropping parent_id/roots_only, so
    ``await dn.sandboxes.list(parent_id=p)`` raised TypeError on a call the
    sync client answered. hasattr can never see that.

    One-directional, like the existence walk: a parameter only the ASYNC twin
    takes breaks nothing for code moving sync -> async, so it is not a gap.
    """
    gaps = []
    for name in _public_members(sync_obj):
        full = f"{path}.{name}"
        if full in _ASYNC_SURFACE_EXEMPT:
            continue
        twin = _ASYNC_NAME_OVERRIDES.get(name, name)
        if not hasattr(async_obj, twin):
            continue          # a missing member is _async_surface_gaps' finding
        sync_value, async_value = getattr(sync_obj, name), getattr(async_obj, twin)
        if _is_sub_client(sync_value):
            gaps += _async_signature_gaps(sync_value, async_value, full)
            continue
        if not callable(sync_value):
            continue
        if not callable(async_value):
            gaps.append(f"{full}: callable on the sync client, not on the async one")
            continue
        if (full not in _ASYNC_SYNC_TWIN_OK
                and not inspect.iscoroutinefunction(async_value)
                and not inspect.isasyncgenfunction(async_value)):
            # Identical name, identical signature, still unusable: `await` on a
            # plain def raises at runtime, and neither of the other two gates
            # looks at what the twin actually is.
            gaps.append(f"{full}: async twin is a plain def — cannot be awaited")
            continue
        # Both sides are bound methods here, so `self` is already gone. All four
        # shapes the clients use (def / async def / generator / async generator)
        # report their parameters identically, so one comparison covers them.
        sync_params = inspect.signature(sync_value).parameters
        async_params = inspect.signature(async_value).parameters
        for pname, param in sync_params.items():
            if f"{full}({pname})" in _ASYNC_PARAM_EXEMPT:
                continue
            twin_param = async_params.get(pname)
            if twin_param is None:
                gaps.append(f"{full}({pname}): not accepted by the async twin")
            elif twin_param.default != param.default:
                gaps.append(f"{full}({pname}): default {param.default!r} -> {twin_param.default!r}")
            elif twin_param.kind != param.kind:
                # e.g. positional on one side, keyword-only on the other — the
                # call still type-checks by name and then fails at runtime.
                gaps.append(f"{full}({pname}): {param.kind.name} -> {twin_param.kind.name}")
        # The other direction, but only for parameters that are REQUIRED. An
        # async-only knob with a default is fine (sync code that never passes it
        # keeps working); one without a default makes the translated call raise
        # TypeError, which the sync-side walk above can never see because the
        # parameter does not exist there to iterate.
        for pname, param in async_params.items():
            if pname in sync_params or f"{full}({pname})" in _ASYNC_PARAM_EXEMPT:
                continue
            if param.default is inspect.Parameter.empty and param.kind not in (
                    inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
                gaps.append(f"{full}({pname}): required by the async twin only")
    return gaps


def _twin_roots():
    """The sync/async object pairs both reflection passes walk. Two entry
    points, because a sandbox handle is not reachable from the client without
    a live API — between them they cover every sub-client."""
    import platinum.aio as aio
    sync_dn = Platinum(token="x", api_url="http://127.0.0.1:1")
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    return [(sync_dn, dn, "client"),
            (Sandbox(sync_dn, "sbx_x"), aio.AsyncSandbox(dn, "sbx_x"), "sandbox")]


# Three gates, kept apart because they fail on three different mistakes:
# implemented-but-undeclared (existence), implemented-but-incomplete
# (signatures), and declared-but-unimplemented (the manifest).


def test_async_mirrors_sync_surface():
    """platinum.aio must expose every public member the sync client does.

    Reflected against the real sync client rather than the manifest, because
    that is what catches an op which is implemented but never declared — how
    sandboxes.children stayed invisible to both parity gates for a release.
    """
    gaps = []
    for sync_obj, async_obj, label in _twin_roots():
        gaps += _async_surface_gaps(sync_obj, async_obj, label)
    assert not gaps, f"on the sync client but missing from platinum.aio: {gaps}"


def test_async_twins_accept_the_same_arguments():
    """A mirrored NAME with a narrower signature is still a broken mirror —
    see _async_signature_gaps for the one that shipped."""
    gaps = []
    for sync_obj, async_obj, label in _twin_roots():
        gaps += _async_signature_gaps(sync_obj, async_obj, label)
    assert not gaps, f"async twin narrower than the sync method: {gaps}"


def test_signature_gate_sees_both_directions(monkeypatch):
    """The gate itself, against the two shapes it exists to tell apart.

    A REQUIRED async-only parameter breaks the translated call (`await
    op()` raises TypeError) and the sync-side walk cannot see it, because the
    parameter does not exist there to iterate. An OPTIONAL async-only knob
    breaks nothing and must stay legal, or every timeout argument becomes a
    false positive.
    """
    import platinum.aio as aio

    async def required_extra(self, sandbox_id, *, tenant):
        return []

    async def optional_extra(self, sandbox_id, *, timeout=None):
        return []

    def gaps():
        out = []
        for sync_obj, async_obj, label in _twin_roots():
            out += _async_signature_gaps(sync_obj, async_obj, label)
        return out

    monkeypatch.setattr(aio._AsyncSandboxes, "children", required_extra)
    assert any("(tenant): required by the async twin only" in g for g in gaps())

    monkeypatch.setattr(aio._AsyncSandboxes, "children", optional_extra)
    assert not gaps()


def test_parity_manifest_implemented_on_async_client():
    """The reverse direction: declared in sdk-parity.json, never implemented on
    the async client. Its own test so an installed-package run (no manifest on
    disk) skips visibly here instead of taking the reflection gates down with
    it — or, worse, passing silently."""
    manifest_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 "..", "..", "sdk-parity.json")
    if not os.path.exists(manifest_path):
        pytest.skip("sdk-parity.json not present (installed-package run)")
    with open(manifest_path) as f:
        manifest = json.load(f)
    import platinum.aio as aio
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    roots = {"client": dn, "sandbox": aio.AsyncSandbox(dn, "sbx_x")}
    missing = []
    for root, obj in roots.items():
        for e in manifest[root]:
            cur = obj
            ok = True
            for part in e["py"].split("."):
                if not hasattr(cur, part):
                    ok = False
                    break
                cur = getattr(cur, part)
            if not ok:
                missing.append(f"async {root}.{e['py']}")
    assert not missing, f"async client missing: {missing}"


def test_list_runtime_filter_reaches_the_query_string():
    """runtime= rides next to state=; unset, it is absent rather than 'None'."""
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"rows": [], "total": 0, "has_more": False})
    with Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
        dn.sandboxes.list(runtime="cell")
        dn.sandboxes.list(state="running")
    assert seen[0]["runtime"] == "cell"
    assert "runtime" not in seen[1]


def test_create_runtime_reaches_the_body_and_is_omitted_when_unset():
    seen = []
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "sbx_1", "state": "provisioning"})
    with Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
        dn.sandboxes.create(template="pt-base", runtime="cell")
        dn.sandboxes.create(template="pt-base")
    assert seen[0]["runtime"] == "cell"
    assert "runtime" not in seen[1]


def test_serialize_network_residential_proxy():
    from platinum import serialize_network
    assert serialize_network({"residential_proxy": True}) == {"residential_proxy": True}
    assert serialize_network({"residentialProxy": {"country": "us"}}) == {"residential_proxy": {"country": "us"}}
    assert "residential_proxy" not in serialize_network({"allow_out": ["1.1.1.1"]})


def test_browser_create_pause_resume_wait_out_the_server():
    # The server may take ~120 s for the sandbox plus ~90 s for CDP, inside its
    # 255 s request cap; a client deadline under that turns a slow success into an error.
    for client_s, want in ((60.0, 260.0), (600.0, 600.0)):
        dn = Platinum(token="tok", api_url="http://t", timeout=client_s,
                      transport=httpx.MockTransport(lambda req: httpx.Response(200, json={})))
        seen = []
        real = dn.request

        def spy(method, path, *a, timeout=None, **kw):
            seen.append(timeout)
            return {}

        dn.request = spy
        dn.browsers.create()
        dn.browsers.pause("brw_1")
        dn.browsers.resume("brw_1")
        dn.request = real
        assert seen == [want, want, want]


def test_browsers_namespace_routes_and_idempotency_header():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.url.query.decode(), req.content, req.headers.get("idempotency-key")))
        return httpx.Response(200, json={"id": "brw_1"})

    dn = make_client(handler)
    dn.browsers.create(name="x", idle_timeout_minutes=5, idempotency_key="key-12345")
    dn.browsers.list(limit=2, offset=4)
    dn.browsers.get("brw_1")
    dn.browsers.pause("brw_1")
    dn.browsers.resume("brw_1")
    dn.browsers.cdp_url("brw_1", ttl_seconds=120, rotate=True)
    dn.browsers.delete("brw_1")
    assert [(m, p) for m, p, *_ in seen] == [
        ("POST", "/v1/browsers"), ("GET", "/v1/browsers"), ("GET", "/v1/browsers/brw_1"),
        ("POST", "/v1/browsers/brw_1/pause"), ("POST", "/v1/browsers/brw_1/resume"),
        ("POST", "/v1/browsers/brw_1/cdp-url"), ("DELETE", "/v1/browsers/brw_1"),
    ]
    assert json.loads(seen[0][3]) == {"name": "x", "idle_timeout_minutes": 5}
    assert seen[0][4] == "key-12345"
    assert seen[1][2] == "limit=2&offset=4"
    assert json.loads(seen[5][3]) == {"ttl_seconds": 120, "rotate": True}


def test_browser_profiles_routes_and_bodies():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.url.query.decode(), req.content))
        return httpx.Response(200, json={"id": "bpf_1"})

    dn = make_client(handler)
    state = {"cookies": [{"name": "a", "value": "b", "domain": "x.test"}], "origins": []}
    dn.browsers.profiles.create("work")
    dn.browsers.profiles.list(limit=3)
    dn.browsers.profiles.get("bpf_1")
    dn.browsers.profiles.upload("bpf_1", state)
    dn.browsers.profiles.download("bpf_1")
    dn.browsers.save_profile("brw_1", "bpf_1")
    dn.browsers.create(profile_id="bpf_1", headful=True)
    dn.browsers.profiles.delete("bpf_1")
    assert [(m, p) for m, p, *_ in seen] == [
        ("POST", "/v1/browsers/profiles"), ("GET", "/v1/browsers/profiles"), ("GET", "/v1/browsers/profiles/bpf_1"),
        ("PUT", "/v1/browsers/profiles/bpf_1/state"), ("GET", "/v1/browsers/profiles/bpf_1/state"),
        ("POST", "/v1/browsers/brw_1/save-profile"), ("POST", "/v1/browsers"), ("DELETE", "/v1/browsers/profiles/bpf_1"),
    ]
    assert json.loads(seen[0][3]) == {"name": "work"}
    assert seen[1][2] == "limit=3"
    assert json.loads(seen[3][3]) == state
    assert json.loads(seen[5][3]) == {"profile_id": "bpf_1"}
    assert json.loads(seen[6][3]) == {"profile_id": "bpf_1", "headful": True}
    with pytest.raises(ValidationError) as error:
        dn.browsers.profiles.get("../x")
    assert error.value.code == "invalid_resource_id"
    assert len(seen) == 8


def test_browser_start_url_and_guarded_save():
    seen = []
    refuse = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        if refuse:
            return httpx.Response(409, json={"code": "profile_save_refused", "error": "save refused",
                                             "missing_origins": ["https://app.example.com"], "cookie_count": 0})
        return httpx.Response(200, json={"id": "bpf_1"})

    dn = make_client(handler)
    dn.browsers.create(profile_id="bpf_1", start_url="https://app.example.com/login")
    dn.browsers.save_profile("brw_1", "bpf_1", require_origins=["https://app.example.com"], min_cookies=2)
    dn.browsers.save_profile("brw_1", "bpf_1")
    assert seen[0][2] == {"profile_id": "bpf_1", "start_url": "https://app.example.com/login"}
    assert seen[1][2] == {"profile_id": "bpf_1", "require_origins": ["https://app.example.com"], "min_cookies": 2}
    assert seen[2][2] == {"profile_id": "bpf_1"}
    refuse.append(1)
    with pytest.raises(ConflictError) as error:
        dn.browsers.save_profile("brw_1", "bpf_1", require_origins=["https://app.example.com"])
    assert error.value.code == "profile_save_refused"
    assert error.value.body["missing_origins"] == ["https://app.example.com"]


def test_full_browser_profiles_sync_and_async():
    archive = bytes([0x28, 0xB5, 0x2F, 0xFD, 1, 2, 3])
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.headers.get("content-type"), req.content))
        if req.method == "GET" and req.url.path.endswith("/archive"):
            return httpx.Response(200, content=archive, headers={"content-type": "application/zstd"})
        return httpx.Response(200, json={"id": "bpf_1", "format": "full", "current": None, "versions": []})

    def check(down):
        assert [(m, p) for m, p, *_ in seen] == [
            ("POST", "/v1/browsers/profiles"), ("POST", "/v1/browsers/brw_1/save-profile"),
            ("PUT", "/v1/browsers/profiles/bpf_1/archive"), ("GET", "/v1/browsers/profiles/bpf_1/archive"),
            ("GET", "/v1/browsers/profiles/bpf_1/versions"), ("POST", "/v1/browsers/profiles/bpf_1/rollback"),
        ]
        assert json.loads(seen[0][3]) == {"name": "work", "format": "full"}
        assert json.loads(seen[1][3]) == {"profile_id": "bpf_1", "format": "full", "service_worker_cache": True}
        assert seen[2][2] == "application/zstd" and seen[2][3] == archive
        assert down == archive
        assert json.loads(seen[5][3]) == {"version": 2}

    dn = make_client(handler)
    dn.browsers.profiles.create("work", format="full")
    dn.browsers.save_profile("brw_1", "bpf_1", format="full", service_worker_cache=True)
    dn.browsers.profiles.upload_archive("bpf_1", archive)
    down = dn.browsers.profiles.download_archive("bpf_1")
    dn.browsers.profiles.versions("bpf_1")
    dn.browsers.profiles.rollback("bpf_1", 2)
    check(down)
    seen.clear()

    async def go():
        async with make_async_client(handler) as adn:
            await adn.browsers.profiles.create("work", format="full")
            await adn.browsers.save_profile("brw_1", "bpf_1", format="full", service_worker_cache=True)
            await adn.browsers.profiles.upload_archive("bpf_1", archive)
            d = await adn.browsers.profiles.download_archive("bpf_1")
            await adn.browsers.profiles.versions("bpf_1")
            await adn.browsers.profiles.rollback("bpf_1", 2)
            return d

    check(run(go()))


def test_browser_persist_and_load_profile_sync_and_async():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.content))
        return httpx.Response(200, json={"id": "brw_1", "chromium_restarted": False})

    def check():
        assert [(m, p) for m, p, _ in seen] == [
            ("POST", "/v1/browsers"), ("POST", "/v1/browsers/brw_1/load-profile"), ("DELETE", "/v1/browsers/brw_1"),
            ("DELETE", "/v1/browsers/profiles/bpf_1/lease"),
        ]
        assert json.loads(seen[0][2]) == {"profile_id": "bpf_1", "persist": True}
        assert json.loads(seen[1][2]) == {"profile_id": "bpf_2"}

    dn = make_client(handler)
    dn.browsers.create(profile_id="bpf_1", persist=True)
    assert dn.browsers.load_profile("brw_1", "bpf_2")["chromium_restarted"] is False
    dn.browsers.delete("brw_1")
    dn.browsers.profiles.release_lease("bpf_1")
    check()
    seen.clear()

    async def go():
        async with make_async_client(handler) as adn:
            await adn.browsers.create(profile_id="bpf_1", persist=True)
            await adn.browsers.load_profile("brw_1", "bpf_2")
            await adn.browsers.delete("brw_1")
            await adn.browsers.profiles.release_lease("bpf_1")

    run(go())
    check()
    with pytest.raises(ValidationError):
        dn.browsers.load_profile("../x", "bpf_1")


def test_browser_create_sends_proxy():
    seen = []

    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "brw_1"})

    dn = make_client(handler)
    dn.browsers.create(proxy={"server": "socks5://p.example:1080", "username": "u", "password": "pw", "country": "DE"})
    dn.browsers.create(proxy={"type": "managed", "country": "US"})
    dn.browsers.create(name="n")

    async def go():
        async with make_async_client(handler) as adn:
            await adn.browsers.create(proxy={"type": "managed", "country": "US"})

    run(go())
    assert seen == [
        {"proxy": {"server": "socks5://p.example:1080", "username": "u", "password": "pw", "country": "DE"}},
        {"proxy": {"type": "managed", "country": "US"}},
        {"name": "n"},
        {"proxy": {"type": "managed", "country": "US"}},
    ]


KID = "poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U"


def _signing_key_calls(seen):
    assert [(m, p) for m, p, _ in seen] == [
        ("POST", "/v1/browsers/signing-keys"), ("POST", "/v1/browsers/signing-keys"), ("GET", "/v1/browsers/signing-keys"),
        ("GET", f"/v1/browsers/signing-keys/{KID}"), ("POST", f"/v1/browsers/signing-keys/{KID}/rotate"),
        ("POST", "/v1/browsers"), ("DELETE", f"/v1/browsers/signing-keys/{KID}"),
    ]
    assert json.loads(seen[0][2]) == {}
    assert json.loads(seen[1][2]) == {"name": "agent", "signature_agent": "https://bots.example", "private_key": {"kty": "OKP", "crv": "Ed25519", "d": "dd"}}
    assert json.loads(seen[4][2]) == {"overlap_seconds": 3600}
    assert json.loads(seen[5][2]) == {"web_bot_auth": {"key_id": KID}}


def test_browser_signing_keys_routes_and_bodies():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.content))
        return httpx.Response(200, json={"id": KID})

    with make_client(handler) as dn:
        dn.browsers.signing_keys.create()
        dn.browsers.signing_keys.create(name="agent", signature_agent="https://bots.example",
                                        private_key={"kty": "OKP", "crv": "Ed25519", "d": "dd"})
        dn.browsers.signing_keys.list()
        dn.browsers.signing_keys.get(KID)
        dn.browsers.signing_keys.rotate(KID, overlap_seconds=3600)
        dn.browsers.create(web_bot_auth={"key_id": KID})
        dn.browsers.signing_keys.delete(KID)
        with pytest.raises(ValidationError):
            dn.browsers.signing_keys.get("../x")
    _signing_key_calls(seen)


def test_async_browser_signing_keys_routes():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.content))
        return httpx.Response(200, json={"id": KID})

    async def go():
        async with make_async_client(handler) as dn:
            await dn.browsers.signing_keys.create()
            await dn.browsers.signing_keys.create(name="agent", signature_agent="https://bots.example",
                                                  private_key={"kty": "OKP", "crv": "Ed25519", "d": "dd"})
            await dn.browsers.signing_keys.list()
            await dn.browsers.signing_keys.get(KID)
            await dn.browsers.signing_keys.rotate(KID, overlap_seconds=3600)
            await dn.browsers.create(web_bot_auth={"key_id": KID})
            await dn.browsers.signing_keys.delete(KID)

    run(go())
    _signing_key_calls(seen)


def test_async_browser_profiles_routes():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.content))
        return httpx.Response(200, json={"id": "bpf_1"})

    async def go():
        async with make_async_client(handler) as dn:
            await dn.browsers.profiles.create("work")
            await dn.browsers.profiles.list()
            await dn.browsers.profiles.get("bpf_1")
            await dn.browsers.profiles.upload("bpf_1", {"cookies": [], "origins": []})
            await dn.browsers.profiles.download("bpf_1")
            await dn.browsers.save_profile("brw_1", "bpf_1")
            await dn.browsers.create(profile_id="bpf_1")
            await dn.browsers.profiles.delete("bpf_1")

    run(go())
    assert [(m, p) for m, p, _ in seen] == [
        ("POST", "/v1/browsers/profiles"), ("GET", "/v1/browsers/profiles"), ("GET", "/v1/browsers/profiles/bpf_1"),
        ("PUT", "/v1/browsers/profiles/bpf_1/state"), ("GET", "/v1/browsers/profiles/bpf_1/state"),
        ("POST", "/v1/browsers/brw_1/save-profile"), ("POST", "/v1/browsers"), ("DELETE", "/v1/browsers/profiles/bpf_1"),
    ]
    assert json.loads(seen[5][2]) == {"profile_id": "bpf_1"}
    assert json.loads(seen[6][2]) == {"profile_id": "bpf_1"}


def _files_handler(seen):
    def handler(req):
        seen.append((req.method, req.url.raw_path.decode(), req.content, req.headers.get("content-type")))
        if req.method == "GET" and "/downloads/" in req.url.path:
            return httpx.Response(200, content=b"%PDF\x00\xff", headers={"content-type": "application/pdf"})
        return httpx.Response(200, json={"name": "x", "deleted": True, "downloads": [], "uploads": [],
                                         "path": "/var/lib/pt-browser-files/uploads/cv.pdf"})
    return handler


_FILES_CALLS = [
    ("GET", "/v1/browsers/brw_1/downloads"), ("GET", "/v1/browsers/brw_1/downloads/Q3%20report%20%281%29.pdf"),
    ("DELETE", "/v1/browsers/brw_1/downloads/r%C3%A9sum%C3%A9.pdf"), ("POST", "/v1/browsers/brw_1/uploads?name=cv+2026.pdf"),
    ("GET", "/v1/browsers/brw_1/uploads"), ("DELETE", "/v1/browsers/brw_1/uploads/cv%202026.pdf"),
]
_BAD_NAMES = ["../x", ".bashrc", "a/b", "", "a\nb", "a" * 256]


class _FakeCdp:
    def __init__(self):
        self.sent = []

    def send(self, method, params=None):
        self.sent.append((method, params))
        if method == "DOM.getDocument":
            return {"root": {"nodeId": 1}}
        if method == "DOM.querySelector":
            return {"nodeId": 7 if params["selector"] == "#cv" else 0}
        return {}


class _AsyncFakeCdp(_FakeCdp):
    async def send(self, method, params=None):  # type: ignore[override]
        return _FakeCdp.send(self, method, params)


def test_browser_files_and_set_file_input():
    seen = []
    dn = make_client(_files_handler(seen))
    dn.browsers.downloads.list("brw_1")
    assert dn.browsers.downloads.read("brw_1", "Q3 report (1).pdf") == b"%PDF\x00\xff"
    dn.browsers.downloads.delete("brw_1", "résumé.pdf")
    assert dn.browsers.uploads.create("brw_1", "cv 2026.pdf", b"%PDF")["path"] == "/var/lib/pt-browser-files/uploads/cv.pdf"
    dn.browsers.uploads.list("brw_1")
    dn.browsers.uploads.delete("brw_1", "cv 2026.pdf")
    assert [(m, p) for m, p, *_ in seen] == _FILES_CALLS
    assert seen[3][2:] == (b"%PDF", "application/octet-stream")
    for bad in _BAD_NAMES:
        for call in (lambda: dn.browsers.downloads.read("brw_1", bad), lambda: dn.browsers.downloads.delete("brw_1", bad),
                     lambda: dn.browsers.uploads.create("brw_1", bad, b"x"), lambda: dn.browsers.uploads.delete("brw_1", bad)):
            with pytest.raises(ValidationError) as error:
                call()
            assert error.value.code == "invalid_file_name"
    assert len(seen) == 6
    cdp = _FakeCdp()
    dn.browsers.set_file_input(cdp, "#cv", "/var/lib/pt-browser-files/uploads/cv.pdf")
    assert cdp.sent == [("DOM.getDocument", {"depth": 0}), ("DOM.querySelector", {"nodeId": 1, "selector": "#cv"}),
                        ("DOM.setFileInputFiles", {"nodeId": 7, "files": ["/var/lib/pt-browser-files/uploads/cv.pdf"]})]
    with pytest.raises(ValueError):
        dn.browsers.set_file_input(cdp, "#nope", ["/x"])


def test_async_browser_files_and_set_file_input():
    seen = []
    cdp = _AsyncFakeCdp()

    async def go():
        async with make_async_client(_files_handler(seen)) as dn:
            await dn.browsers.downloads.list("brw_1")
            assert await dn.browsers.downloads.read("brw_1", "Q3 report (1).pdf") == b"%PDF\x00\xff"
            await dn.browsers.downloads.delete("brw_1", "résumé.pdf")
            await dn.browsers.uploads.create("brw_1", "cv 2026.pdf", b"%PDF")
            await dn.browsers.uploads.list("brw_1")
            await dn.browsers.uploads.delete("brw_1", "cv 2026.pdf")
            await dn.browsers.set_file_input(cdp, "#cv", ["/var/lib/pt-browser-files/uploads/cv.pdf"])

    run(go())
    assert [(m, p) for m, p, *_ in seen] == _FILES_CALLS
    assert cdp.sent[-1] == ("DOM.setFileInputFiles", {"nodeId": 7, "files": ["/var/lib/pt-browser-files/uploads/cv.pdf"]})


def test_browser_metadata_and_sealed_profiles_sync_and_async():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.url.params, req.content))
        return httpx.Response(200, json={"id": "bpf_1", "rows": [], "total": 0, "has_more": False})

    def calls(dn):
        dn.browsers.create(name="x", metadata={"owner": "u1"})
        dn.browsers.list(limit=5, metadata={"owner": "u 1&x", "team": "t"})
        dn.browsers.profiles.create("work", exportable=False, metadata={"owner": "u1"})
        dn.browsers.profiles.list(metadata={"owner": "u1"})
        dn.browsers.profiles.update("bpf_1", exportable=False)
        dn.browsers.profiles.update("bpf_1", metadata={"owner": "u2"})

    def check():
        assert [(m, p) for m, p, *_ in seen] == [
            ("POST", "/v1/browsers"), ("GET", "/v1/browsers"), ("POST", "/v1/browsers/profiles"),
            ("GET", "/v1/browsers/profiles"), ("PATCH", "/v1/browsers/profiles/bpf_1"), ("PATCH", "/v1/browsers/profiles/bpf_1"),
        ]
        assert json.loads(seen[0][3]) == {"name": "x", "metadata": {"owner": "u1"}}
        assert dict(seen[1][2]) == {"limit": "5", "metadata[owner]": "u 1&x", "metadata[team]": "t"}
        assert json.loads(seen[2][3]) == {"name": "work", "exportable": False, "metadata": {"owner": "u1"}}
        assert dict(seen[3][2]) == {"metadata[owner]": "u1"}
        assert json.loads(seen[4][3]) == {"exportable": False}
        assert json.loads(seen[5][3]) == {"metadata": {"owner": "u2"}}

    calls(make_client(handler))
    check()
    # An empty value would be dropped from the query and the list would answer with every row.
    with pytest.raises(ValueError):
        make_client(handler).browsers.list(metadata={"owner": ""})
    seen.clear()

    async def go():
        async with make_async_client(handler) as adn:
            await adn.browsers.create(name="x", metadata={"owner": "u1"})
            await adn.browsers.list(limit=5, metadata={"owner": "u 1&x", "team": "t"})
            await adn.browsers.profiles.create("work", exportable=False, metadata={"owner": "u1"})
            await adn.browsers.profiles.list(metadata={"owner": "u1"})
            await adn.browsers.profiles.update("bpf_1", exportable=False)
            await adn.browsers.profiles.update("bpf_1", metadata={"owner": "u2"})

    run(go())
    check()


def test_get_blocked_connections_reads_the_blocked_route_sync_and_async():
    seen = []
    body = {"sandbox_id": "sbx_1", "live": True, "state": "running", "capacity": 200, "evicted": 0,
            "entries": [{"destination": "example.org", "port": 443, "protocol": "tcp", "via": "proxy",
                         "count": 1, "first_seen": "2026-11-30T00:00:00.000Z", "last_seen": "2026-11-30T00:00:00.000Z"}]}

    def handler(request):
        seen.append((request.method, request.url.path))
        return httpx.Response(200, json=body)

    with make_client(handler) as dn:
        assert Sandbox(dn, "sbx_1").get_blocked_connections() == body

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            assert await AsyncSandbox(adn, "sbx_1").get_blocked_connections() == body

    run(scenario())
    assert seen == [("GET", "/v1/sandboxes/sbx_1/network/blocked")] * 2


def _from_snapshot_handler(seen):
    def handler(request):
        seen.append(request)
        if request.method == "POST":
            return httpx.Response(201, json={"id": "sbx_new", "snapshot_id": "snap_1", "snapshot_of": "sbx_gone", "state": "resuming"})
        gets = sum(1 for r in seen if r.method == "GET")
        return httpx.Response(200, json={"id": "sbx_new", "state": "resuming" if gets < 2 else "running"})
    return handler


def test_from_snapshot_posts_the_id_waits_and_polls_until_running():
    seen = []
    sbx = make_client(_from_snapshot_handler(seen)).sandboxes.from_snapshot("snap_1", wait_for_running=True, wait_timeout_ms=5_000)
    assert sbx.id == "sbx_new"
    post = seen[0]
    assert post.method == "POST" and post.url.path == "/v1/sandboxes/from-snapshot"
    assert json.loads(post.content) == {"snapshot_id": "snap_1"}
    assert post.url.params["wait_for_state"] == "running"
    assert [r.method for r in seen].count("GET") == 2


def test_async_from_snapshot_and_snapshots_by_id():
    seen = []

    def handler(request):
        if request.url.path.endswith("/from-snapshot"):
            return _from_snapshot_handler(seen)(request)
        seen.append(request)
        if request.method == "DELETE":
            return httpx.Response(200, json={"id": "snap_1", "deleted": True})
        if "/snapshots/" in request.url.path:
            return httpx.Response(200, json={"id": "snap_1", "durable": True, "sandbox_deleted": True})
        return _from_snapshot_handler(seen)(request)

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            sbx = await adn.sandboxes.from_snapshot("snap_1", wait_for_running=True, wait_timeout_ms=5_000)
            got = await adn.snapshots.get("snap_1")
            gone = await adn.snapshots.delete("snap_1")
            return sbx.id, got["durable"], gone["deleted"]
    assert run(go()) == ("sbx_new", True, True)
    paths = [f"{r.method} {r.url.path}" for r in seen if "/snapshots/" in r.url.path]
    assert paths == ["GET /v1/sandboxes/snapshots/snap_1", "DELETE /v1/sandboxes/snapshots/snap_1"]


def test_snapshots_by_id_refuse_a_path_in_the_id():
    seen = []
    dn = make_client(lambda r: seen.append(r) or httpx.Response(200, json={}))
    with pytest.raises(ValidationError):
        dn.snapshots.delete("../sbx_x")
    with pytest.raises(ValidationError):
        dn.snapshots.get("a/b")
    assert seen == []


def _resume_handler(seen):
    def handler(request):
        seen.append(request)
        if request.method == "POST":
            return httpx.Response(202, json={"id": "sbx_1", "state": "starting"})
        gets = sum(1 for r in seen if r.method == "GET")
        return httpx.Response(200, json={"id": "sbx_1", "state": "starting" if gets < 2 else "running"})
    return handler


def test_resume_waits_for_running_like_pause_waits_for_stopped():
    # resume() used to return on the POST's `starting`, so a command sent right
    # after it got 409 sandbox_not_running.
    seen = []
    dn = make_client(_resume_handler(seen))
    platinum.Sandbox(dn, "sbx_1").resume()
    post = seen[0]
    assert post.method == "POST" and post.url.path == "/v1/sandboxes/sbx_1/resume"
    assert post.url.params["wait_for_state"] == "running"
    assert post.url.params["wait_timeout_ms"] == "30000"
    assert [r.method for r in seen].count("GET") == 2


def test_async_resume_waits_for_running():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_resume_handler(seen))) as adn:
            await AsyncSandbox(adn, "sbx_1").resume()
    run(go())
    assert seen[0].url.params["wait_for_state"] == "running"
    assert [r.method for r in seen].count("GET") == 2

# files.write of any size: the edge refuses a request body over 100 MB before it
# reaches the API, and a control plane may state a lower per-write limit.
def _parts_fake(put=None, exit_code=0):
    seen = []

    def handler(req):
        body = req.read()
        seen.append((req.method, req.url.params.get("path"), body))
        if req.method == "PUT":
            r = put(req) if put else None
            return r or httpx.Response(200, json={"ok": True})
        return httpx.Response(200, json={"result": {"stdout": "", "stderr": "cat: write error" if exit_code else "",
                                                   "exit_code": exit_code}})
    return seen, handler


def _part_puts(seen):
    return sorted((p, b) for m, p, b in seen if m == "PUT" and ".pt-part-" in p)


def _execs(seen):
    return [json.loads(b)["cmd"] for m, _, b in seen if m == "POST"]


def test_files_write_413_with_max_bytes_resends_in_parts_joined_in_place():
    def put(req):
        if req.url.params.get("path") == "/w/out.txt":
            return httpx.Response(413, json={"code": "payload_too_large", "max_bytes": 4})
        return None
    seen, handler = _parts_fake(put)
    Sandbox(make_client(handler), "sbx_1").files.write("/w/out.txt", "abcdefghij")
    parts = _part_puts(seen)
    assert [b for _, b in parts] == [b"abcd", b"efgh", b"ij"]
    for i, (p, _) in enumerate(parts):
        assert re.fullmatch(rf"/w/\.pt-part-[0-9a-f]{{12}}-{i}", p)
    [join] = _execs(seen)
    assert join[:2] == ["sh", "-c"] and 'cat -- "$@" > "$d"' in join[2]
    assert join[3:] == ["sh", "/w/out.txt", *[p for p, _ in parts]]


def test_files_write_over_one_part_skips_the_single_request_and_atomic_renames():
    seen, handler = _parts_fake()
    Sandbox(make_client(handler), "sbx_1").files.write("/big.bin", bytes(platinum.FILE_WRITE_PART_BYTES + 5), atomic=True)
    assert not any(p == "/big.bin" for m, p, _ in seen if m == "PUT")
    assert sorted(len(b) for _, b in _part_puts(seen)) == [5, platinum.FILE_WRITE_PART_BYTES]
    [join] = _execs(seen)
    assert 'mv -f -- "$t" "$d"' in join[2] and join[4] == "/big.bin"
    assert re.fullmatch(r"/\.pt-part-[0-9a-f]{12}-all", join[5])
    assert join[6:] == [p for p, _ in _part_puts(seen)]


def test_files_write_failed_part_removes_the_parts_and_raises():
    seen, handler = _parts_fake(lambda req: httpx.Response(500, json={"error": "boom"})
                                if req.url.params.get("path", "").endswith("-1") else None)
    with pytest.raises(PlatinumError):
        Sandbox(make_client(handler), "sbx_1").files.write("rel.bin", bytes(platinum.FILE_WRITE_PART_BYTES * 2 + 1))
    [rm] = _execs(seen)
    assert rm[:3] == ["rm", "-f", "--"]
    # Every part is removed, whether or not its upload started (the first failure stops the rest).
    assert sorted(int(p.rsplit("-", 1)[1]) for p in rm[3:] if not p.endswith("-all")) == [0, 1, 2]
    assert {p for m, p, _ in seen if m == "PUT"} <= set(rm[3:])
    assert all(re.fullmatch(r"\.pt-part-[0-9a-f]{12}-([0-2]|all)", p) for p in rm[3:])


def test_files_write_join_failure_raises_file_write_join_failed():
    seen, handler = _parts_fake(exit_code=1)
    with pytest.raises(PlatinumError) as e:
        Sandbox(make_client(handler), "sbx_1").files.write("/x", bytes(platinum.FILE_WRITE_PART_BYTES + 1))
    assert e.value.code == "file_write_join_failed"
    join, rm = _execs(seen)
    assert join[0] == "sh" and rm[:3] == ["rm", "-f", "--"]
    assert sorted(p for p in rm[3:] if not p.endswith("-all")) == [p for p, _ in _part_puts(seen)]


def test_files_write_over_the_part_cap_is_refused_before_more_requests():
    seen, handler = _parts_fake(lambda req: httpx.Response(413, json={"code": "payload_too_large", "max_bytes": 1024}))
    with pytest.raises(PlatinumError) as e:
        Sandbox(make_client(handler), "sbx_1").files.write("/x", bytes(1024 * 257))
    assert e.value.status == 413 and len(seen) == 1


def test_async_files_write_join_failure_removes_the_parts():
    seen, handler = _parts_fake(lambda req: httpx.Response(413, json={"code": "payload_too_large", "max_bytes": 4})
                                if req.url.params.get("path") == "/x" else None, exit_code=1)

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            await AsyncSandbox(adn, "sbx_1").files.write("/x", b"abcdefghij")
    with pytest.raises(PlatinumError) as e:
        run(go())
    assert e.value.code == "file_write_join_failed"
    join, rm = _execs(seen)
    assert rm[:3] == ["rm", "-f", "--"]
    assert sorted(p for p in rm[3:] if not p.endswith("-all")) == [p for p, _ in _part_puts(seen)]


def test_files_write_edge_html_413_is_raised_as_before():
    seen, handler = _parts_fake(lambda req: httpx.Response(413, text="<html>413 Payload Too Large</html>"))
    with pytest.raises(PlatinumError) as e:
        Sandbox(make_client(handler), "sbx_1").files.write("/x", b"hi")
    assert e.value.status == 413 and len(seen) == 1


def test_async_files_write_resends_in_parts_after_a_413_with_max_bytes():
    def put(req):
        if req.url.params.get("path") == "/w/out.txt":
            return httpx.Response(413, json={"code": "payload_too_large", "max_bytes": 4})
        return None
    seen, handler = _parts_fake(put)

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            await AsyncSandbox(adn, "sbx_1").files.write("/w/out.txt", b"abcdefghij", atomic=True)
    run(go())
    assert [b for _, b in _part_puts(seen)] == [b"abcd", b"efgh", b"ij"]
    [join] = _execs(seen)
    assert 'mv -f -- "$t" "$d"' in join[2] and join[4] == "/w/out.txt"


# ── exec_reply_cut: the command ran, so it is never sent again ─────────────
# The API answers 500 exec_reply_cut when the command ran and its reply was cut
# on the way back. Sending the call again runs the command again, so
# ``command_ran: True`` wins over any other retry signal (_retry.should_retry).

_REPLY_CUT = {
    "error": "the command ran in the sandbox, but its reply was cut off on the way back",
    "code": "exec_reply_cut", "retryable": False, "command_ran": True,
}


def test_exec_reply_cut_is_raised_after_one_request():
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(500, json=_REPLY_CUT)
    with pytest.raises(ServerError) as ei:
        Sandbox(make_client(handler), "sbx_1").sh("echo run >> /tmp/runs")
    assert len(calls) == 1
    assert ei.value.code == "exec_reply_cut"
    assert ei.value.body["command_ran"] is True


@pytest.mark.parametrize("status,body,headers", [
    (503, {"code": "exec_reply_cut", "command_ran": True}, {}),
    (500, _REPLY_CUT, {"should-retry": "true"}),
    (500, {**_REPLY_CUT, "retryable": True}, {}),
])
def test_command_ran_is_not_retried_where_status_or_header_alone_would_be(status, body, headers):
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(status, json=body, headers=headers)
    with pytest.raises(PlatinumError):
        Sandbox(make_client(handler), "sbx_1").exec(["sh", "-c", "echo run >> /tmp/runs"])
    assert len(calls) == 1

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as c:
            await AsyncSandbox(c, "sbx_1").exec(["sh", "-c", "echo run >> /tmp/runs"])
    calls.clear()
    with pytest.raises(PlatinumError):
        run(go())
    assert len(calls) == 1


_TRANSPORT_LOST = {
    "error": "exec lost its connection to the sandbox after the command was sent",
    "code": "exec_transport", "retryable": False, "command_ran": None,
}


@pytest.mark.parametrize("status,body,headers", [
    (500, _TRANSPORT_LOST, {}),
    (503, {"code": "exec_transport", "command_ran": None}, {}),
    (500, _TRANSPORT_LOST, {"should-retry": "true"}),
])
def test_exec_transport_command_ran_null_is_sent_once(status, body, headers):
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(status, json=body, headers=headers)
    with pytest.raises(PlatinumError) as ei:
        Sandbox(make_client(handler), "sbx_1").exec(["sh", "-c", "echo run >> /tmp/runs"])
    assert len(calls) == 1
    assert ei.value.code == "exec_transport"


def test_a_500_on_post_exec_is_never_retried():
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(500, json={"error": "internal error", "code": "internal"})
    with pytest.raises(ServerError):
        Sandbox(make_client(handler), "sbx_1").exec("true")
    assert len(calls) == 1


def test_command_ran_true_on_an_idempotent_502_is_not_retried():
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(502, json=_REPLY_CUT)
    with pytest.raises(ServerError):
        make_client(handler).request("GET", "/v1/sandboxes/sbx_1")
    assert len(calls) == 1


def test_command_ran_false_keeps_its_retry():
    calls = []

    def handler(req):
        calls.append(req)
        if len(calls) == 1:
            return httpx.Response(503, json={"code": "exec_output_budget_exhausted", "retryable": True, "command_ran": False},
                                  headers={"retry-after": "0"})
        return httpx.Response(200, json={"result": {"ok": True, "stdout": "once\n", "exit_code": 0}})
    assert Sandbox(make_client(handler), "sbx_1").exec("true").stdout == "once\n"
    assert len(calls) == 2
