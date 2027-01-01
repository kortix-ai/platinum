"""client.apps: what each call sends, and what a waited release, a refusal and a redirect become. Every case runs on the
sync and the async client."""
import asyncio
import inspect
import json
import textwrap
from typing import Any, Callable, Dict, List, Optional, Tuple

import httpx
import pytest

from platinum import AppDeploymentNotLiveError, NotFoundError, Platinum, PlatinumError, ServerError, ValidationError, _apps
from platinum.aio import AsyncPlatinum

Call = Callable[[Any], Any]
Seen = List[Tuple[str, str, Dict[str, str], Optional[Any]]]
GIT = {"kind": "git", "repo": "https://git.example/acme/api", "token": "dummy_credential"}
STATIC = {"kind": "static", "bundle_s3_key": "apps/static/k.tar.gz", "spa": True}


def _both(call: Call, handler: Callable[[httpx.Request], httpx.Response], **client: Any) -> List[Any]:
    """What ``call`` returned or raised on the sync client, and on the async one."""
    opts: Dict[str, Any] = {"token": "t", "api_url": "http://t", "transport": httpx.MockTransport(handler), **client}

    def sync() -> Any:
        with Platinum(**opts) as pt:
            return call(pt.apps)

    async def go() -> Any:
        async with AsyncPlatinum(**opts) as pt:
            return await call(pt.apps)
    out: List[Any] = []
    for run in (sync, lambda: asyncio.run(go())):
        try:
            out.append(run())
        except PlatinumError as e:
            out.append(e)
    return out


def _recorder(seen: Seen, status: int = 200, body: Any = None) -> Callable[[httpx.Request], httpx.Response]:
    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.method, r.url.path, dict(r.url.params), json.loads(r.content) if r.content else None))
        return httpx.Response(status, json={"ok": True} if body is None else body)
    return h


EVERY = {"source": GIT, "name": "API", "health_path": "/up", "health_allow_auth": True, "auto_deploy": False, "cpu": 2, "ram_mb": 2048,
         "disk_gb": 10, "replicas": 3, "sleep_after_minutes": 15, "access_mode": "password", "access_secret": "correct horse",
         "volumes": {"/data": "cache", "/ref": {"volume": "ref", "read_only": True}}, "release_cmd": ["npm", "run", "migrate"],
         "start_cmd": ["node", "server.js", ""], "ports": {"admin": 9000}}
ENV_IN = {"A": "1", "B": {"value": "2", "secret": True}, "C": None, "D": "", "E": {"keep": True}}
ENV_SENT = {"A": {"value": "1"}, "B": {"value": "2", "secret": True}, "C": None, "D": {"value": ""}, "E": {"keep": True}}

LOGS, TOKEN = "https://logs.example/v1/logs", {"authorization": "Bearer dummy_credential"}
SINCE = "2026-12-28T10:00:00+05:30"
SAVED: Dict[str, Any] = {"q": "a b&c", "vm": "sbx_1", "release": 3, "trace": "a" * 32, "since": SINCE, "until": SINCE}

# (call on client.apps, method, path, query, body)
ROUTES: List[Tuple[Call, str, str, Dict[str, str], Optional[Any]]] = [
    (lambda a: a.list(), "GET", "/v1/apps", {}, None),
    (lambda a: a.get("app_1"), "GET", "/v1/apps/app_1", {}, None),
    # What is left out is not sent, so the API's defaults hold.
    (lambda a: a.create(slug="web", port=80), "POST", "/v1/apps", {}, {"slug": "web", "port": 80}),
    (lambda a: a.create(slug="site", source=STATIC), "POST", "/v1/apps", {}, {"slug": "site", "source": STATIC}),
    (lambda a: a.create(slug="web", port=80, region="eu-west", runtime_env={"A": "1"}, build_env={"B": "2"}, **EVERY), "POST", "/v1/apps", {},
     {"slug": "web", "port": 80, "region": "eu-west", "runtime_env": {"A": {"value": "1"}}, "build_env": {"B": {"value": "2"}}, **EVERY}),
    (lambda a: a.update("app_1", port=3000), "PATCH", "/v1/apps/app_1", {}, {"port": 3000}),
    (lambda a: a.update("app_1", **EVERY), "PATCH", "/v1/apps/app_1", {}, EVERY),
    (lambda a: a.update("app_1", env_mode="merge", runtime_env=ENV_IN, build_env=ENV_IN), "PATCH", "/v1/apps/app_1", {},
     {"env_mode": "merge", "runtime_env": ENV_SENT, "build_env": ENV_SENT}),
    (lambda a: a.update("app_1", name=None, cpu=None, sleep_after_minutes=None, access_secret=None, volumes=None, release_cmd=None, start_cmd=None, ports=None),
     "PATCH", "/v1/apps/app_1", {},
     {"name": None, "cpu": None, "sleep_after_minutes": None, "access_secret": None, "volumes": None, "release_cmd": None, "start_cmd": None, "ports": None}),
    # The login of the app's image is removed by a null.
    (lambda a: a.update("app_1", source={"kind": "image", "token": None}), "PATCH", "/v1/apps/app_1", {}, {"source": {"kind": "image", "token": None}}),
    (lambda a: a.update("app_1", volumes={}, runtime_env={}), "PATCH", "/v1/apps/app_1", {}, {"volumes": {}, "runtime_env": {}}),
    (lambda a: a.delete("app_1"), "DELETE", "/v1/apps/app_1", {}, None),
    (lambda a: a.deploy("app_1"), "POST", "/v1/apps/app_1/deploy", {}, {}),
    (lambda a: a.deploy("app_1", source=GIT), "POST", "/v1/apps/app_1/deploy", {}, {"source": GIT}),
    (lambda a: a.rollback("app_1"), "POST", "/v1/apps/app_1/rollback", {}, {}),
    (lambda a: a.rollback("app_1", to_release=3), "POST", "/v1/apps/app_1/rollback", {}, {"to_release": 3}),
    (lambda a: a.rollback("app_1", to_deployment_id="dep_2"), "POST", "/v1/apps/app_1/rollback", {}, {"to_deployment_id": "dep_2"}),
    (lambda a: a.stop("app_1"), "POST", "/v1/apps/app_1/stop", {}, {}),
    (lambda a: a.start("app_1"), "POST", "/v1/apps/app_1/start", {}, {}),
    (lambda a: a.restart("app_1"), "POST", "/v1/apps/app_1/restart", {}, {}),
    (lambda a: a.list_deployments(), "GET", "/v1/apps/deployments", {}, None),
    (lambda a: a.deployments("app_1"), "GET", "/v1/apps/app_1/deployments", {}, None),
    (lambda a: a.get_deployment("app_1", "dep_2"), "GET", "/v1/apps/app_1/deployments/dep_2", {}, None),
    (lambda a: a.deployment_logs("app_1", "dep_2", cursor=40), "GET", "/v1/apps/app_1/deployments/dep_2/logs", {"cursor": "40"}, None),
    (lambda a: a.cancel_deployment("app_1", "dep_2"), "POST", "/v1/apps/app_1/deployments/dep_2/cancel", {}, {}),
    (lambda a: a.exec("app_1", ["ls", "-la"]), "POST", "/v1/apps/app_1/exec", {}, {"cmd": ["ls", "-la"]}),
    (lambda a: a.exec("app_1", ["env"], cwd="/srv", env={"K": "v"}, timeout_ms=85_000), "POST", "/v1/apps/app_1/exec", {},
     {"cmd": ["env"], "cwd": "/srv", "env": {"K": "v"}, "timeout_ms": 85_000}),
    (lambda a: a.logs("app_1"), "GET", "/v1/apps/app_1/logs", {}, None),
    (lambda a: a.logs("app_1", lines=50), "GET", "/v1/apps/app_1/logs", {"lines": "50"}, None),
    (lambda a: a.logs("app_1", lines=5, vm="sbx_2"), "GET", "/v1/apps/app_1/vms/sbx_2/logs", {"lines": "5"}, None),
    (lambda a: a.exec("app_1", ["ls"], vm="sbx_2", cwd="/"), "POST", "/v1/apps/app_1/vms/sbx_2/exec", {}, {"cmd": ["ls"], "cwd": "/"}),
    (lambda a: a.logs_search("app_1"), "GET", "/v1/apps/app_1/logs/search", {}, None),
    (lambda a: a.logs_search("app_1", **SAVED, level=["warn", "error"], limit=5, cursor="c"), "GET", "/v1/apps/app_1/logs/search",
     {**SAVED, "release": "3", "level": "warn,error", "limit": "5", "cursor": "c"}, None),
    (lambda a: a.logs_search("app_1", tail="t", level="error", limit=9), "GET", "/v1/apps/app_1/logs/search", {"tail": "t", "level": "error", "limit": "9"}, None),
    (lambda a: a.logs_search("app_1", q=""), "GET", "/v1/apps/app_1/logs/search", {}, None),
    (lambda a: a.logs_summary("app_1", **SAVED, level="info"), "GET", "/v1/apps/app_1/logs/summary", {**SAVED, "release": "3", "level": "info"}, None),
    (lambda a: a.requests("app_1", range="7d", vm="sbx_1", release=3), "GET", "/v1/apps/app_1/requests", {"range": "7d", "vm": "sbx_1", "release": "3"}, None),
    (lambda a: a.traces("app_1", since=SINCE, until=SINCE, min_ms=0, errors=True, route="GET /users/:id", vm="sbx_1", release=3, sort="slow", limit=5, cursor="c"),
     "GET", "/v1/apps/app_1/traces", {"since": SINCE, "until": SINCE, "min_ms": "0", "errors": "true", "route": "GET /users/:id", "vm": "sbx_1",
                                      "release": "3", "sort": "slow", "limit": "5", "cursor": "c"}, None),
    (lambda a: a.trace("app_1", "a" * 32, span="b" * 16), "GET", "/v1/apps/app_1/traces/" + "a" * 32, {"span": "b" * 16}, None),
    (lambda a: a.telemetry("app_1"), "GET", "/v1/apps/app_1/telemetry", {}, None),
    (lambda a: a.metrics("app_1"), "GET", "/v1/apps/app_1/metrics", {}, None),
    (lambda a: a.metrics("app_1", range="7d", vm="sbx_1"), "GET", "/v1/apps/app_1/metrics", {"range": "7d", "vm": "sbx_1"}, None),
    (lambda a: a.github_install(), "GET", "/v1/apps/github/install", {}, None),
    (lambda a: a.domains.list("app_1"), "GET", "/v1/apps/app_1/domains", {}, None),
    (lambda a: a.domains.add("app_1", " api.example.com "), "POST", "/v1/apps/app_1/domains", {}, {"hostname": "api.example.com"}),
    (lambda a: a.domains.verify("app_1", "dom_3"), "POST", "/v1/apps/app_1/domains/dom_3/verify", {}, {}),
    (lambda a: a.domains.remove("app_1", "dom_3"), "DELETE", "/v1/apps/app_1/domains/dom_3", {}, None),
    (lambda a: a.connections.list(), "GET", "/v1/apps/connections", {}, None),
    (lambda a: a.connections.create("dummy_credential"), "POST", "/v1/apps/connections", {}, {"token": "dummy_credential"}),
    (lambda a: a.connections.create("dummy_credential", name="ci"), "POST", "/v1/apps/connections", {}, {"token": "dummy_credential", "name": "ci"}),
    (lambda a: a.connections.delete("gc_4"), "DELETE", "/v1/apps/connections/gc_4", {}, None),
    (lambda a: a.connections.repos("gc_4"), "GET", "/v1/apps/connections/gc_4/repos", {}, None),
    (lambda a: a.connections.repos("gc_4", q="api", cursor="2"), "GET", "/v1/apps/connections/gc_4/repos", {"q": "api", "cursor": "2"}, None),
    (lambda a: a.previews.list("app_1"), "GET", "/v1/apps/app_1/previews", {}, None),
    (lambda a: a.previews.deploy("app_1", 7), "POST", "/v1/apps/app_1/previews/7/deploy", {}, {}),
    (lambda a: a.alerts.list("app_1"), "GET", "/v1/apps/app_1/alerts", {}, None),
    (lambda a: a.alerts.set("app_1", "app_down", on=False), "PUT", "/v1/apps/app_1/alerts/app_down", {}, {"on": False}),
    (lambda a: a.alerts.set("app_1", "cpu", on=True, threshold=80, for_minutes=5, email=False, webhook=True), "PUT", "/v1/apps/app_1/alerts/cpu", {},
     {"on": True, "threshold": 80, "for_minutes": 5, "email": False, "webhook": True}),
    (lambda a: a.alerts.reset("app_1", "cpu"), "DELETE", "/v1/apps/app_1/alerts/cpu", {}, None),
    (lambda a: a.log_targets.list(), "GET", "/v1/apps/log-targets", {}, None),
    (lambda a: a.log_targets.create(format="otlp", url=LOGS), "POST", "/v1/apps/log-targets", {}, {"format": "otlp", "url": LOGS}),
    (lambda a: a.log_targets.create(format="jsonl", url=LOGS, headers=TOKEN, app_id="app_1"), "POST", "/v1/apps/log-targets", {},
     {"format": "jsonl", "url": LOGS, "headers": TOKEN, "app_id": "app_1"}),
    (lambda a: a.log_targets.update("alt_1", url=LOGS, headers={}), "PATCH", "/v1/apps/log-targets/alt_1", {}, {"url": LOGS, "headers": {}}),
    (lambda a: a.log_targets.update("alt_1", headers=TOKEN), "PATCH", "/v1/apps/log-targets/alt_1", {}, {"headers": TOKEN}),
    (lambda a: a.log_targets.update("alt_1", resume=True), "PATCH", "/v1/apps/log-targets/alt_1", {}, {"resume": True}),
    (lambda a: a.log_targets.delete("alt_1"), "DELETE", "/v1/apps/log-targets/alt_1", {}, None),
    (lambda a: a.log_targets.test("alt_1"), "POST", "/v1/apps/log-targets/alt_1/test", {}, {}),
]


@pytest.mark.parametrize("call,method,path,query,body", ROUTES)
def test_each_call_sends_its_route(call: Call, method: str, path: str, query: Dict[str, str], body: Optional[Any]) -> None:
    seen: Seen = []
    assert _both(call, _recorder(seen)) == [{"ok": True}] * 2
    assert seen == [(method, path, query, body)] * 2


@pytest.mark.parametrize("call", [c for c, method, *_ in ROUTES if method != "GET"])
@pytest.mark.parametrize("status,body", [
    (429, {"error": "slow down", "code": "rate_limited"}),
    (503, {"error": "busy", "code": "unavailable", "retryable": True}),
    (None, None),
])
def test_a_change_is_sent_once_whatever_the_answer(call: Call, status: Optional[int], body: Any) -> None:
    sent: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        sent.append(r.method)
        if status is None:
            raise httpx.ConnectError("refused", request=r)
        return httpx.Response(status, json=body)
    assert all(isinstance(r, PlatinumError) and r.status == (status or 0) for r in _both(call, h))
    assert len(sent) == 2


def test_a_read_is_sent_again() -> None:
    seen: Seen = []
    _both(lambda a: a.get("app_1"), _recorder(seen, 503, {"error": "upstream unavailable"}), retries=1)
    assert len(seen) == 4


@pytest.mark.parametrize("call", [lambda a: a.get("app_1"), lambda a: a.deploy("app_1", source=GIT), lambda a: a.create(slug="web", port=80, source=GIT),
                                  lambda a: a.connections.create("dummy_credential")])
@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
@pytest.mark.parametrize("location", ["http://elsewhere/v1/apps", "/v1/apps/other"])
def test_a_redirect_is_refused_and_nothing_is_sent_on(call: Call, status: int, location: str) -> None:
    sent: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        sent.append(str(r.url))
        return httpx.Response(status, headers={"location": location})
    for r in _both(call, h):
        assert isinstance(r, PlatinumError) and (r.status, r.code) == (status, "redirect_refused")
    assert len(sent) == 2 and not any("elsewhere" in u or "other" in u for u in sent)


HEADERS_REFUSED: List[Call] = [
    lambda a: a.log_targets.create(format="otlp", url=LOGS, headers=list(TOKEN.items())),
    lambda a: a.log_targets.create(format="otlp", url=LOGS, headers=httpx.Headers(TOKEN)),
    lambda a: a.log_targets.update("alt_1", headers={"authorization": b"Bearer dummy_credential"}),
    lambda a: a.log_targets.update("alt_1", headers={"authorization": None}),
]
REFUSED: List[Call] = [
    lambda a: a.get("../x"),
    lambda a: a.get(""),
    lambda a: a.get_deployment("app_1", "d/1"),
    lambda a: a.rollback("app_1", to_deployment_id=""),
    lambda a: a.update("app_1"),
    lambda a: a.update("app_1", env_mode="merge"),
    lambda a: a.update("app_1", env_mode="add", runtime_env={"A": "1"}),
    lambda a: a.update("app_1", start_cmd="npm start"),
    lambda a: a.update("app_1", ports=9000),
    lambda a: a.create(slug="web", port=80, ports=[9000]),
    lambda a: a.create(slug="web", port=80, release_cmd="npm run migrate"),
    lambda a: a.create(slug="web", port=80, release_cmd=[]),
    lambda a: a.create(slug="web", port=80, runtime_env={"PORT": 80}),
    lambda a: a.create(slug="web", port=80, runtime_env=["PORT=80"]),
    lambda a: a.create(slug="web", port=80, build_env={"A": {"secret": True}}),
    lambda a: a.update("app_1", volumes=["/data"]),
    lambda a: a.exec("app_1", "ls -la"),
    lambda a: a.exec("app_1", ["env"], env={"N": 1}),
    # A VM that is no id never means another one, and an empty filter never means all there is.
    lambda a: a.exec("app_1", ["ls"], vm=""),
    lambda a: a.exec("app_1", ["ls"], vm="../x"),
    lambda a: a.logs("app_1", vm=""),
    lambda a: a.logs_search("app_1", vm=""),
    lambda a: a.logs_search("app_1", level=[]),
    lambda a: a.logs_search("app_1", tail=""),
    lambda a: a.logs_summary("app_1", trace=""),
    lambda a: a.requests("app_1", vm=""),
    lambda a: a.traces("app_1", route=""),
    lambda a: a.metrics("app_1", vm=""),
    lambda a: a.trace("app_1", "a" * 32, span=""),
    lambda a: a.trace("app_1", "../x"),
    lambda a: a.telemetry("../a"),
    lambda a: a.domains.add("app_1", " "),
    lambda a: a.domains.verify("app_1", "dom?x"),
    lambda a: a.domains.remove("app_1", ""),
    lambda a: a.connections.create(""),
    lambda a: a.connections.repos("gc 4"),
    lambda a: a.previews.deploy("app_1", 0),
    lambda a: a.previews.deploy("app_1", "7"),
    lambda a: a.previews.deploy("app_1", True),
    lambda a: a.previews.deploy("a/b", 7),
    lambda a: a.alerts.set("app_1", "cpu"),
    lambda a: a.alerts.set("app_1", "../cpu", on=True),
    lambda a: a.alerts.reset("app_1", ""),
    lambda a: a.log_targets.update("alt_1"),
    lambda a: a.log_targets.update("../alt_1", resume=True),
    lambda a: a.log_targets.delete(""),
    lambda a: a.log_targets.test("a/b"),
    *HEADERS_REFUSED,
]


@pytest.mark.parametrize("call", REFUSED)
def test_what_cannot_be_meant_is_refused_before_any_request(call: Call) -> None:
    seen: Seen = []
    assert all(isinstance(r, ValidationError) for r in _both(call, _recorder(seen)))
    assert seen == []


@pytest.mark.parametrize("call", HEADERS_REFUSED)
def test_a_refused_header_is_not_repeated(call: Call) -> None:
    for r in _both(call, _recorder([])):
        assert r.body == {"field": "headers"} and "dummy_credential" not in f"{r}{r!r}"


WAITED: List[Call] = [
    lambda a: a.create(slug="web", port=80, source=GIT, wait_for_live=True),
    lambda a: a.update("app_1", port=3000, wait_for_live=True),
    lambda a: a.deploy("app_1", wait_for_live=True),
    lambda a: a.rollback("app_1", wait_for_live=True),
]


@pytest.mark.parametrize("call", WAITED)
def test_a_waited_release_that_fails_raises_the_release(call: Call) -> None:
    release = {"id": "dep_9", "seq": 9, "status": "failed", "error": "health check failed", "release_cmd_may_have_run": True}
    seen: Seen = []
    # An update answers 200, the others 502.
    for status in (200, 502):
        for r in _both(call, _recorder(seen, status, {"id": "app_1", "deployment": release})):
            assert isinstance(r, AppDeploymentNotLiveError) and isinstance(r, ServerError)
            assert (r.status, r.code, r.deployment, r.body["id"]) == (502, "release_not_live", release, "app_1")
            assert str(r) == "release 9 (dep_9) did not go live: failed: health check failed"
    assert [q for _, _, q, _ in seen] == [{"wait_for_state": "live"}] * 4
    # A 502 about no release stays what it is.
    for r in _both(call, _recorder(seen, 502, {"error": "no answer", "code": "git_unreachable"})):
        assert isinstance(r, ServerError) and r.code == "git_unreachable"


@pytest.mark.parametrize("answer", [{}, {"deployment": None}, {"deployment": {}}, {"deployment": {"id": "dep_9", "seq": 9}}, {"deployment": {"id": "dep_9", "status": "live"}}])
def test_a_waited_release_is_live_only_when_the_answer_says_so(answer: Dict[str, Any]) -> None:
    body = {"id": "app_1", "redeploy_queued": True, **answer}
    for r in _both(WAITED[1], _recorder([], 200, body)):
        assert isinstance(r, AppDeploymentNotLiveError) and r.deployment is None and r.body == body
    # The API stopped waiting while the release was still on its way.
    booting = {"id": "dep_9", "seq": 9, "status": "booting"}
    for r in _both(WAITED[1], _recorder([], 200, {**body, "deployment": booting})):
        assert isinstance(r, AppDeploymentNotLiveError) and r.deployment == booting


def test_a_waited_call_returns_a_live_release_and_an_edit_that_queued_none() -> None:
    live = {"id": "app_1", "redeploy_queued": True, "deployment": {"id": "dep_9", "seq": 9, "status": "live"}}
    nothing = {"id": "app_1", "redeploy_queued": False}
    for body in (live, nothing):
        assert _both(WAITED[1], _recorder([], 200, body)) == [body] * 2
    # Not waited: the queued release is the answer, whatever its state.
    queued = {"deployment": {"id": "dep_9", "seq": 9, "status": "queued"}}
    assert _both(lambda a: a.deploy("app_1"), _recorder([], 202, queued)) == [queued] * 2


def test_waiting_extends_only_the_time_to_answer_and_never_shortens_it() -> None:
    seen: List[Dict[str, Any]] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r.extensions["timeout"])
        return httpx.Response(200, json={})
    _both(lambda a: a.deploy("app_1"), h, timeout=30.0)
    _both(WAITED[2], h, timeout=30.0)
    _both(WAITED[2], h, timeout=1800.0)
    assert [t["read"] for t in seen] == [30.0, 30.0, 1260.0, 1260.0, 1800.0, 1800.0]
    assert [t["connect"] for t in seen] == [30.0] * 4 + [1800.0] * 2


def test_a_command_has_time_to_run_and_to_answer() -> None:
    reads: List[float] = []

    def h(r: httpx.Request) -> httpx.Response:
        reads.append(r.extensions["timeout"]["read"])
        return httpx.Response(200, json={})
    _both(lambda a: a.exec("app_1", ["sleep", "80"], timeout_ms=85_000), h, timeout=5.0)
    _both(lambda a: a.exec("app_1", ["true"]), h, timeout=5.0)
    _both(lambda a: a.exec("app_1", ["true"], timeout_ms=1_000), h, timeout=300.0)
    assert reads == [115.0, 115.0, 60.0, 60.0, 300.0, 300.0]


def test_an_error_answer_raises_its_class() -> None:
    for r in _both(lambda a: a.get("app_1"), _recorder([], 404, {"error": "app not found"})):
        assert isinstance(r, NotFoundError)


def test_the_module_docstring_example_runs() -> None:
    doc = inspect.cleandoc(_apps.__doc__ or "")
    code = textwrap.dedent("\n".join(ln for ln in doc.splitlines() if ln.startswith("    ")))
    seen: Seen = []
    answer = {"id": "app_1", "stdout": "", "deployment": {"id": "dep_1", "seq": 1, "status": "live"}}
    with Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen, 200, answer))) as pt:
        exec(compile(code, "_apps.py", "exec"), {"pt": pt})
    assert [(m, p) for m, p, _, _ in seen] == [("POST", "/v1/apps"), ("PATCH", "/v1/apps/app_1"), ("POST", "/v1/apps/app_1/exec"),
                                              ("POST", "/v1/apps/app_1/rollback")]
