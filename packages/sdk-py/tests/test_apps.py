import asyncio
import json
from typing import Any, Callable, Dict, List, Optional, Tuple

import httpx
import pytest

from platinum import NotFoundError, Platinum, ServerError, ValidationError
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
                        sleep_after_minutes=15, volumes={"/data": "cache", "/ref": {"volume": "ref", "read_only": True}},
                        wait_for_live=True),
     "POST", "/v1/apps", {"wait_for_state": "live"},
     {"slug": "web", "port": 8080, "source": {"kind": "image", "image": "nginx@sha256:ab"}, "cpu": 2,
      "sleep_after_minutes": 15, "volumes": {"/data": "cache", "/ref": {"volume": "ref", "read_only": True}}}),
    (lambda a: a.update("app_1", runtime_env={"A": "1"}, auto_deploy=False), "PATCH", "/v1/apps/app_1", {},
     {"runtime_env": {"A": "1"}, "auto_deploy": False}),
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
    (lambda a: a.domains.list("app_1"), "GET", "/v1/apps/app_1/domains", {}, None),
    (lambda a: a.domains.add("app_1", "api.example.com"), "POST", "/v1/apps/app_1/domains", {},
     {"hostname": "api.example.com"}),
    (lambda a: a.domains.verify("app_1", "dom_3"), "POST", "/v1/apps/app_1/domains/dom_3/verify", {}, None),
    (lambda a: a.domains.remove("app_1", "dom_3"), "DELETE", "/v1/apps/app_1/domains/dom_3", {}, None),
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


def test_wait_for_live_outlasts_the_default_timeout() -> None:
    timeouts: List[Any] = []

    def h(r: httpx.Request) -> httpx.Response:
        timeouts.append(r.extensions["timeout"]["read"])
        return httpx.Response(200, json={})
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    pt.apps.deploy("app_1")
    pt.apps.deploy("app_1", wait_for_live=True)
    assert timeouts[0] < 20 * 60 < timeouts[1]


@pytest.mark.parametrize("call", [
    lambda a: a.get("../x"),
    lambda a: a.get(""),
    lambda a: a.get_deployment("app_1", "d/1"),
    lambda a: a.domains.verify("app_1", "dom?x"),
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
