"""Offline unit tests — every request goes through httpx.MockTransport, so
``pytest`` passes with no control plane, no network, no credentials.

Run:  pip install -e '.[test]' && pytest
"""

import asyncio
import json
import os

import httpx
import pytest

import platinum
from platinum import (
    AsyncPlatinum,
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
    RateLimitError,
    Sandbox,
    ServerError,
    Template,
    ValidationError,
)


def make_client(handler):
    return Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


# ── constructor ────────────────────────────────────────────────────────────

def test_token_env_fallback(monkeypatch):
    monkeypatch.delenv("PT_TOKEN", raising=False)
    with pytest.raises(ValueError):
        Platinum(api_url="http://t")
    monkeypatch.setenv("PT_TOKEN", "env-tok")
    assert Platinum(api_url="http://t").token == "env-tok"


def test_api_url_trailing_slash():
    assert Platinum(token="t", api_url="http://a//").api_url == "http://a"


def test_share_removed_from_surface():
    """virtio-fs share is disabled — neither client exposes `.share`."""
    assert not hasattr(Sandbox(Platinum(token="t", api_url="http://t"), "sbx_x"), "share")
    assert not hasattr(AsyncSandbox(AsyncPlatinum(token="t", api_url="http://t"), "sbx_x"), "share")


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


def test_async_mirrors_sync_surface():
    """Every sync method in the parity manifest must exist on the async client
    with the same (python) name — keeps platinum.aio from drifting."""
    import platinum.aio as aio
    manifest_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 "..", "..", "sdk-parity.json")
    if not os.path.exists(manifest_path):
        pytest.skip("sdk-parity.json not present (installed-package run)")
    with open(manifest_path) as f:
        manifest = json.load(f)
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    sbx = aio.AsyncSandbox(dn, "sbx_x")
    roots = {"client": dn, "sandbox": sbx}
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
