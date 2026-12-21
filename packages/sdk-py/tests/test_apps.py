import asyncio
import inspect
import json
import re
import textwrap
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import httpx
import pytest

from platinum import AppDeploymentNotLiveError, NotFoundError, Platinum, PlatinumError, ServerError, ValidationError
from platinum import _apps
from platinum.aio import AsyncPlatinum

Seen = List[Tuple[str, str, Dict[str, str], Optional[Any]]]


def _recorder(seen: Seen, status: int = 200, body: Any = None) -> Callable[[httpx.Request], httpx.Response]:
    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.method, r.url.path, dict(r.url.params), json.loads(r.content) if r.content else None))
        return httpx.Response(status, json={"ok": True} if body is None else body)
    return h


# (call on client.apps, method, path, query, body)
ROUTES: List[Tuple[Callable[[Any], Any], str, str, Dict[str, str], Optional[Any]]] = [
    (lambda a: a.list(), "GET", "/v1/apps", {}, None),
    (lambda a: a.get("app_1"), "GET", "/v1/apps/app_1", {}, None),
    (lambda a: a.create(slug="web", port=8080, source={"kind": "image", "image": "nginx@sha256:ab"}, cpu=2,
                        sleep_after_minutes=15, wait_for_live=True),
     "POST", "/v1/apps", {"wait_for_state": "live"},
     {"slug": "web", "port": 8080, "source": {"kind": "image", "image": "nginx@sha256:ab"}, "cpu": 2,
      "sleep_after_minutes": 15}),
    (lambda a: a.update("app_1", runtime_env={"A": "1"}, auto_deploy=False), "PATCH", "/v1/apps/app_1", {},
     {"runtime_env": {"A": {"value": "1"}}, "auto_deploy": False}),
    (lambda a: a.update("app_1", env_mode="merge", runtime_env={"A": "1", "B": {"value": "2", "secret": True}, "C": None},
                        build_env={"D": "", "E": {"keep": True}}), "PATCH", "/v1/apps/app_1", {},
     {"runtime_env": {"A": {"value": "1"}, "B": {"value": "2", "secret": True}, "C": None},
      "build_env": {"D": {"value": ""}, "E": {"keep": True}}, "env_mode": "merge"}),
    (lambda a: a.create(slug="web", port=80, runtime_env={"A": "1"}, build_env={"B": "2"}, access_mode="password",
                        access_secret="correct horse"), "POST", "/v1/apps", {},
     {"slug": "web", "port": 80, "runtime_env": {"A": {"value": "1"}}, "build_env": {"B": {"value": "2"}},
      "access_mode": "password", "access_secret": "correct horse"}),
    (lambda a: a.update("app_1", access_mode="public"), "PATCH", "/v1/apps/app_1", {}, {"access_mode": "public"}),
    (lambda a: a.update("app_1", access_mode="token", access_secret="t0ken-t0ken"),
     "PATCH", "/v1/apps/app_1", {}, {"access_mode": "token", "access_secret": "t0ken-t0ken"}),
    (lambda a: a.exec("app_1", ["ls", "-la"]), "POST", "/v1/apps/app_1/exec", {},
     {"cmd": ["ls", "-la"], "timeout_ms": 30000}),
    (lambda a: a.exec("app_1", ["env"], cwd="/srv", env={"K": "v"}, timeout_ms=85000), "POST", "/v1/apps/app_1/exec", {},
     {"cmd": ["env"], "cwd": "/srv", "env": {"K": "v"}, "timeout_ms": 85000}),
    (lambda a: a.list_deployments(), "GET", "/v1/apps/deployments", {}, None),
    (lambda a: a.github_install(), "GET", "/v1/apps/github/install", {}, None),
    (lambda a: a.delete("app_1"), "DELETE", "/v1/apps/app_1", {}, None),
    (lambda a: a.deploy("app_1"), "POST", "/v1/apps/app_1/deploy", {}, {}),
    (lambda a: a.deploy("app_1", source={"kind": "git", "repo": "r"}, wait_for_live=True),
     "POST", "/v1/apps/app_1/deploy", {"wait_for_state": "live"}, {"source": {"kind": "git", "repo": "r"}}),
    (lambda a: a.deployments("app_1"), "GET", "/v1/apps/app_1/deployments", {}, None),
    (lambda a: a.get_deployment("app_1", "dep_2"), "GET", "/v1/apps/app_1/deployments/dep_2", {}, None),
    (lambda a: a.deployment_logs("app_1", "dep_2", cursor=40), "GET", "/v1/apps/app_1/deployments/dep_2/logs",
     {"cursor": "40"}, None),
    (lambda a: a.cancel_deployment("app_1", "dep_2"), "POST", "/v1/apps/app_1/deployments/dep_2/cancel", {}, None),
    (lambda a: a.rollback("app_1"), "POST", "/v1/apps/app_1/rollback", {}, {}),
    (lambda a: a.rollback("app_1", to_release=3, wait_for_live=True), "POST", "/v1/apps/app_1/rollback",
     {"wait_for_state": "live"}, {"to_release": 3}),
    (lambda a: a.stop("app_1"), "POST", "/v1/apps/app_1/stop", {}, None),
    (lambda a: a.start("app_1"), "POST", "/v1/apps/app_1/start", {}, None),
    (lambda a: a.restart("app_1"), "POST", "/v1/apps/app_1/restart", {}, None),
    (lambda a: a.metrics("app_1", range="24h"), "GET", "/v1/apps/app_1/metrics", {"range": "24h"}, None),
    (lambda a: a.logs("app_1", lines=50), "GET", "/v1/apps/app_1/logs", {"lines": "50"}, None),
    (lambda a: a.connections.list(), "GET", "/v1/apps/connections", {}, None),
    (lambda a: a.connections.create("ghp_x", name="ci"), "POST", "/v1/apps/connections", {},
     {"name": "ci", "token": "ghp_x"}),
    (lambda a: a.connections.delete("gc_4"), "DELETE", "/v1/apps/connections/gc_4", {}, None),
    (lambda a: a.connections.repos("gc_4"), "GET", "/v1/apps/connections/gc_4/repos", {}, None),
]


@pytest.mark.parametrize("call,method,path,query,body", ROUTES)
def test_each_call_sends_its_route_sync_and_async(call: Callable[[Any], Any], method: str, path: str,
                                                  query: Dict[str, str], body: Optional[Any]) -> None:
    seen: Seen = []
    with Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen))) as pt:
        assert call(pt.apps) == {"ok": True}

    async def go() -> Any:
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen))) as apt:
            return await call(apt.apps)
    assert asyncio.run(go()) == {"ok": True}
    assert seen == [(method, path, query, body)] * 2


def test_null_is_sent_only_when_given() -> None:
    seen: Seen = []
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen)))
    pt.apps.create(slug="web", port=80)
    pt.apps.create(slug="web", port=80, sleep_after_minutes=None)
    pt.apps.update("app_1", name=None, cpu=None, sleep_after_minutes=None)
    pt.apps.update("app_1", port=3000)
    assert [b for *_, b in seen] == [
        {"slug": "web", "port": 80},
        {"slug": "web", "port": 80, "sleep_after_minutes": None},
        {"name": None, "cpu": None, "sleep_after_minutes": None},
        {"port": 3000},
    ]
    with pytest.raises(ValueError):
        pt.apps.update("app_1")


def test_wait_for_live_extends_only_the_read_timeout_and_never_shortens_it() -> None:
    timeouts: List[Dict[str, Any]] = []

    def h(r: httpx.Request) -> httpx.Response:
        timeouts.append(r.extensions["timeout"])
        return httpx.Response(200, json={})
    Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)).apps.deploy("app_1")
    Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)).apps.deploy("app_1", wait_for_live=True)
    Platinum(token="t", api_url="http://t", timeout=1800.0,
             transport=httpx.MockTransport(h)).apps.deploy("app_1", wait_for_live=True)
    plain, waited, long_client = timeouts
    assert plain["read"] < 20 * 60 < waited["read"]
    assert waited["connect"] == waited["write"] == waited["pool"] == plain["connect"]
    assert long_client["read"] == 1800.0


@pytest.mark.parametrize("call", [
    lambda a: a.get("../x"),
    lambda a: a.get(""),
    lambda a: a.get_deployment("app_1", "d/1"),
    lambda a: a.connections.repos("gc 4"),
])
def test_a_bad_id_is_refused_before_any_request(call: Callable[[Any], Any]) -> None:
    seen: Seen = []
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen)))
    with pytest.raises(ValidationError):
        call(pt.apps)
    assert seen == []


def test_errors_raise_typed_and_a_failed_release_is_not_sent_again() -> None:
    seen: Seen = []
    pt = Platinum(token="t", api_url="http://t",
                  transport=httpx.MockTransport(_recorder(seen, 404, {"error": "app not found"})))
    with pytest.raises(NotFoundError):
        pt.apps.get("app_1")

    failed = {"status": "failed", "error": "health check failed", "deployment": {"id": "dep_1", "status": "failed"}}
    seen.clear()
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen, 502, failed)))
    with pytest.raises(ServerError) as e:
        pt.apps.deploy("app_1", wait_for_live=True)
    assert e.value.status == 502 and e.value.body["deployment"]["id"] == "dep_1"
    assert len(seen) == 1

    async def go() -> None:
        async with AsyncPlatinum(token="t", api_url="http://t",
                                 transport=httpx.MockTransport(_recorder(seen, 502, failed))) as apt:
            await apt.apps.rollback("app_1", wait_for_live=True)
    seen.clear()
    with pytest.raises(ServerError):
        asyncio.run(go())
    assert len(seen) == 1


def test_rollback_refuses_an_empty_deployment_id_before_any_request() -> None:
    seen: Seen = []
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen)))
    with pytest.raises(ValidationError):
        pt.apps.rollback("app_1", to_deployment_id="")
    assert seen == []


def _both(call: Callable[[Any], Any], handler: Callable[[httpx.Request], httpx.Response],
          **client: Any) -> List[Any]:
    """Runs ``call`` on the sync and the async ``client.apps``: what each returned or raised."""
    out: List[Any] = []
    try:
        out.append(call(Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler), **client).apps))
    except PlatinumError as e:
        out.append(e)

    async def go() -> Any:
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler), **client) as apt:
            return await call(apt.apps)
    try:
        out.append(asyncio.run(go()))
    except PlatinumError as e:
        out.append(e)
    return out


def test_a_waited_update_whose_release_failed_raises() -> None:
    failed = {"id": "app_1", "redeployed": True, "redeploy_queued": True,
              "deployment": {"id": "dep_9", "seq": 9, "status": "failed", "error": "health check failed"}}
    for r in _both(lambda a: a.update("app_1", port=3000, wait_for_live=True),
                   lambda req: httpx.Response(200, json=failed)):
        assert isinstance(r, PlatinumError) and r.code == "release_not_live" and r.body == failed
        assert "health check failed" in str(r)

    no_proofs: List[Dict[str, Any]] = [{}, {"deployment": None}, {"deployment": {}},
                                       {"deployment": {"id": "dep_9", "status": ""}}, {"deployment": {"id": "dep_9"}}]
    for no_proof in no_proofs:
        answer = {"id": "app_1", "redeploy_queued": True, **no_proof}
        for r in _both(lambda a: a.update("app_1", port=3000, wait_for_live=True),
                       lambda req: httpx.Response(200, json=answer)):
            assert isinstance(r, PlatinumError) and r.code == "release_not_live", no_proof

    nothing_queued = {"id": "app_1", "redeploy_queued": False}
    assert _both(lambda a: a.update("app_1", name="x", wait_for_live=True),
                 lambda req: httpx.Response(200, json=nothing_queued)) == [nothing_queued] * 2
    live = {"id": "app_1", "redeploy_queued": True, "deployment": {"id": "dep_9", "seq": 9, "status": "live"}}
    assert _both(lambda a: a.update("app_1", port=3000, wait_for_live=True),
                 lambda req: httpx.Response(200, json=live)) == [live] * 2


def test_a_redirect_to_another_origin_is_refused_and_the_body_never_sent_there() -> None:
    seen: List[Tuple[str, str]] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.url.host, r.content.decode()))
        if r.url.host == "t":
            return httpx.Response(307, headers={"location": "http://elsewhere/v1/apps/connections"})
        return httpx.Response(201, json={"id": "gc_1"})
    for r in _both(lambda a: a.connections.create("ghp_dummy_credential"), h):
        assert isinstance(r, PlatinumError) and r.code == "cross_origin_redirect" and r.status == 0
    assert [host for host, _ in seen] == ["t", "t"]
    assert all("ghp_dummy_credential" not in body for host, body in seen if host != "t")


def test_a_redirect_within_the_origin_is_followed_with_its_body() -> None:
    seen: List[Tuple[str, Optional[Any]]] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.url.path, json.loads(r.content) if r.content else None))
        if r.url.path == "/v1/apps":
            return httpx.Response(307, headers={"location": "http://t/v1/apps/"})
        return httpx.Response(201, json={"id": "app_1"})
    assert _both(lambda a: a.create(slug="web", port=80), h) == [{"id": "app_1"}] * 2
    assert seen == [("/v1/apps", {"slug": "web", "port": 80}), ("/v1/apps/", {"slug": "web", "port": 80})] * 2


MUTATIONS: List[Callable[[Any], Any]] = [
    lambda a: a.create(slug="web", port=80),
    lambda a: a.update("app_1", port=3000),
    lambda a: a.deploy("app_1"),
    lambda a: a.rollback("app_1"),
    lambda a: a.stop("app_1"),
    lambda a: a.start("app_1"),
    lambda a: a.restart("app_1"),
    lambda a: a.cancel_deployment("app_1", "dep_1"),
    lambda a: a.connections.create("ghp_x"),
    lambda a: a.connections.delete("gc_1"),
    lambda a: a.delete("app_1"),
    lambda a: a.exec("app_1", ["./charge-cards"]),
]


@pytest.mark.parametrize("call", MUTATIONS)
@pytest.mark.parametrize("status,body", [
    (429, {"error": "slow down", "code": "rate_limited"}),
    (503, {"error": "busy", "code": "unavailable", "retryable": True}),
    (502, {"error": "no answer", "code": "guest_unreachable"}),
])
def test_a_change_is_sent_once_whatever_the_answer(call: Callable[[Any], Any], status: int, body: Dict[str, Any]) -> None:
    seen: Seen = []
    for r in _both(call, _recorder(seen, status, body)):
        assert isinstance(r, PlatinumError) and r.status == status and r.code == body["code"]
    assert len(seen) == 2  # one request each, sync and async


def test_a_read_is_sent_again() -> None:
    seen: Seen = []
    _both(lambda a: a.get("app_1"), _recorder(seen, 503, {"error": "upstream unavailable"}), retries=1)
    assert len(seen) == 4


@pytest.mark.parametrize("failure", ["retryable_503", "429", "connect_error"])
def test_a_redirected_get_is_retried_alone_never_the_post_before_it(failure: str) -> None:
    seen: List[Tuple[str, str]] = []
    failed_once = {"done": False}

    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.method, r.url.path))
        if r.method == "POST":
            failed_once["done"] = False
            return httpx.Response(303, headers={"location": "/v1/apps/app_1/deployments/dep_1"})
        if not failed_once["done"]:
            failed_once["done"] = True
            if failure == "connect_error":
                raise httpx.ConnectError("refused", request=r)
            if failure == "429":
                return httpx.Response(429, json={"error": "slow down"})
            return httpx.Response(503, json={"error": "busy", "retryable": True})
        return httpx.Response(200, json={"id": "dep_1"})
    assert _both(lambda a: a.deploy("app_1"), h) == [{"id": "dep_1"}] * 2
    hop = [("POST", "/v1/apps/app_1/deploy"), ("GET", "/v1/apps/app_1/deployments/dep_1"),
           ("GET", "/v1/apps/app_1/deployments/dep_1")]
    assert seen == hop * 2


@pytest.mark.parametrize("headers,code", [
    ({}, "invalid_redirect"),
    ({"location": ""}, "invalid_redirect"),
    ({"location": "   "}, "invalid_redirect"),
    ({"location": "http://t/v1/apps/app_1/stop"}, "redirect_loop"),
    ({"location": "/v1/apps/app_1/stop"}, "redirect_loop"),
])
def test_a_redirect_with_no_location_or_back_to_itself_is_refused_at_once(headers: Dict[str, str], code: str) -> None:
    seen: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r.method)
        return httpx.Response(307, headers=headers)
    for r in _both(lambda a: a.stop("app_1"), h):
        assert isinstance(r, PlatinumError) and r.code == code and r.status == 307
    assert seen == ["POST", "POST"]


@pytest.mark.parametrize("redirects,ok", [(20, True), (21, False)])
def test_twenty_redirects_are_followed_and_the_next_refused(redirects: int, ok: bool) -> None:
    seen: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r.url.path)
        k = int(r.url.path.rsplit("/", 1)[1]) if r.url.path.startswith("/hop/") else 0
        if k < redirects:
            return httpx.Response(307, headers={"location": f"/hop/{k + 1}"})
        return httpx.Response(200, json={"hops": k})
    for r in _both(lambda a: a.restart("app_1"), h):
        if ok:
            assert r == {"hops": 20}
        else:
            assert isinstance(r, PlatinumError) and r.code == "too_many_redirects"
    assert len(seen) == 2 * 21


@pytest.mark.parametrize("changing", [False, True])
def test_a_redirect_to_a_fragment_is_the_same_request_and_refused(changing: bool) -> None:
    seen: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r.method)
        return httpx.Response(307, headers={"location": f"#{len(seen)}" if changing else "#one"})
    for r in _both(lambda a: a.stop("app_1"), h):
        assert isinstance(r, PlatinumError) and r.code == "redirect_loop"
    assert seen == ["POST", "POST"]


def test_a_body_a_redirect_dropped_stays_dropped_on_later_hops() -> None:
    seen: List[Tuple[str, str, bytes]] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append((r.method, r.url.path, r.content))
        if r.url.path == "/v1/apps/app_1/deploy":
            return httpx.Response(303, headers={"location": "/v1/apps/app_1/deployments/dep_1"})
        if r.url.path == "/v1/apps/app_1/deployments/dep_1":
            return httpx.Response(307, headers={"location": "/v1/apps/app_1/deployments/dep_1/view"})
        return httpx.Response(200, json={"id": "dep_1"})
    source = {"kind": "git", "repo": "r", "token": "dummy_credential"}
    assert _both(lambda a: a.deploy("app_1", source=source), h) == [{"id": "dep_1"}] * 2
    assert [(m, p) for m, p, _ in seen] == [("POST", "/v1/apps/app_1/deploy"), ("GET", "/v1/apps/app_1/deployments/dep_1"),
                                           ("GET", "/v1/apps/app_1/deployments/dep_1/view")] * 2
    assert [c for m, _, c in seen if m == "GET"] == [b""] * 4


def test_a_redirect_to_an_empty_path_is_the_root_when_looking_for_a_loop() -> None:
    seen: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        target = r.url.raw_path.decode()
        seen.append(f"{r.method} {target}")
        return httpx.Response(307, headers={"location": "#one" if target == "/" else "http://t"})
    for r in _both(lambda a: a.deploy("app_1"), h):
        assert isinstance(r, PlatinumError) and r.code == "redirect_loop"
    assert seen == ["POST /v1/apps/app_1/deploy", "POST /"] * 2


@pytest.mark.parametrize("userinfo", ["user:hunter2", "user", ":hunter2"])
def test_a_redirect_with_credentials_in_its_url_is_refused(userinfo: str) -> None:
    seen: List[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r.method)
        return httpx.Response(307, headers={"location": f"http://{userinfo}@t/v1/apps/app_1/other"})
    for r in _both(lambda a: a.deploy("app_1"), h):
        assert isinstance(r, PlatinumError) and r.code == "invalid_redirect" and r.status == 307
        assert "hunter2" not in str(r)
    assert seen == ["POST", "POST"]


@pytest.mark.parametrize("call", [
    lambda a: a.create(slug="web", port=80, source={"kind": "image", "image": "i:1"}, wait_for_live=True),
    lambda a: a.update("app_1", port=3000, wait_for_live=True),
    lambda a: a.deploy("app_1", wait_for_live=True),
    lambda a: a.rollback("app_1", wait_for_live=True),
])
def test_every_waited_release_that_fails_raises_the_same_code(call: Callable[[Any], Any]) -> None:
    failed = {"id": "app_1", "deployment": {"id": "dep_9", "seq": 9, "status": "failed", "error": "health check failed"}}
    # An update answers 200, the others 502.
    for r in _both(call, lambda req: httpx.Response(200 if req.method == "PATCH" else 502, json=failed)):
        assert isinstance(r, AppDeploymentNotLiveError) and r.code == "release_not_live" and r.status == 502
        assert r.body == failed and r.deployment == failed["deployment"] and "health check failed" in str(r)
    for r in _both(call, lambda req: httpx.Response(502, json={"error": "no answer", "code": "git_unreachable"})):
        assert isinstance(r, ServerError) and r.code == "git_unreachable"


def test_exec_waits_longer_than_its_command_may_run() -> None:
    reads: List[float] = []

    def h(r: httpx.Request) -> httpx.Response:
        reads.append(r.extensions["timeout"]["read"])
        return httpx.Response(200, json={})
    _both(lambda a: a.exec("app_1", ["sleep", "80"], timeout_ms=85_000), h, timeout=5.0)
    _both(lambda a: a.exec("app_1", ["true"], timeout_ms=1_000), h, timeout=300.0)
    assert reads == [115.0, 115.0, 300.0, 300.0]


def test_a_command_given_as_one_string_is_refused_before_any_request() -> None:
    seen: Seen = []
    for r in _both(lambda a: a.exec("app_1", "ls -la"), _recorder(seen)):
        assert isinstance(r, ValidationError) and "list of words" in str(r)
    assert seen == []


def _run_example(code: str, name: str) -> Seen:
    """Runs a documented example as a reader would, and answers what it sent."""
    seen: Seen = []
    answer = {"id": "app_1", "url": "https://api.apps.example/", "exit_code": 0, "stdout": "",
              "deployment": {"id": "dep_1", "seq": 1, "status": "live"}}
    with Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_recorder(seen, body=answer))) as pt:
        exec(compile(code, name, "exec"), {name.split(":")[1]: pt, "db_url": "postgres://db"})
    return seen


def test_the_module_docstring_example_runs() -> None:
    doc = inspect.cleandoc(_apps.__doc__ or "")
    code = textwrap.dedent("\n".join(ln for ln in doc.splitlines() if ln.startswith("    ")))
    seen = _run_example(code, "_apps.py:pt")
    assert [(m, p) for m, p, _, _ in seen][:4] == [
        ("POST", "/v1/apps"), ("PATCH", "/v1/apps/app_1"), ("POST", "/v1/apps/app_1/exec"),
        ("POST", "/v1/apps/app_1/rollback")]
    # What the API takes: a variable is an object, never the bare string (400).
    assert seen[1][3] == {"env_mode": "merge", "runtime_env": {
        "LOG_LEVEL": {"value": "debug"}, "API_KEY": {"value": "...", "secret": True}}}


def test_the_readme_example_runs() -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text()
    blocks = [b for b in re.findall(r"```python\n(.*?)```", readme, re.S) if "dn.apps." in b]
    assert len(blocks) == 1
    assert _run_example(blocks[0], "README.md:dn") == [
        ("POST", "/v1/apps", {"wait_for_state": "live"}, {
            "slug": "api", "port": 8080, "source": {"kind": "git", "repo": "https://github.com/acme/api"},
            "runtime_env": {"LOG_LEVEL": {"value": "info"}, "DATABASE_URL": {"value": "postgres://db", "secret": True}},
            "sleep_after_minutes": 30, "access_mode": "password", "access_secret": "correct horse"}),
        ("PATCH", "/v1/apps/app_1", {}, {"runtime_env": {"LOG_LEVEL": {"value": "debug"}}, "env_mode": "merge"}),
        ("POST", "/v1/apps/app_1/exec", {}, {"cmd": ["ls", "-la"], "timeout_ms": 30000}),
        ("POST", "/v1/apps/app_1/rollback", {}, {}),
    ]
