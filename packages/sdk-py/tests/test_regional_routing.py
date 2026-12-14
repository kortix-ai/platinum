"""Regional routing (platinum/_regional.py): a call about a sandbox or browser
goes to the API host of its region; a create naming a region goes there
directly; a regional host that cannot serve a call hands it to the default host
once. Twin of sdk-ts test/regional-routing.test.ts, run on the sync AND the async
client.

Every test talks through httpx.MockTransport. Hosts are the hosted API's own
(api.platinum.dev / us-east.api.platinum.dev): routing is on only for the hosted
default URL, so the fixtures must use it. Nothing leaves the process.
"""
import asyncio
import inspect
import json
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, List, Optional

import httpx
import pytest

from platinum import KNOWN_REGIONAL_HOSTS, Platinum, PlatinumError
from platinum import _regional, _retry
from platinum._regional import (DOWN_S, MAX_REMEMBERED, REGIONS_TTL_S, RegionalRoutes, create_region,
                                is_bare_resource, regional_fallback, regional_host, routed_id)
from platinum.aio import AsyncPlatinum

HOME = "https://api.platinum.dev"
US = "https://us-east.api.platinum.dev"
KINDS = pytest.mark.parametrize("kind", ["sync", "async"])


@dataclass
class Call:
    method: str
    origin: str
    path: str
    auth: str
    body: Any


def ok(body: Any) -> httpx.Response:
    return httpx.Response(200, json=body)


def status(code: int, body: Any) -> httpx.Response:
    return httpx.Response(code, json=body)


class Rec:
    """A recording transport handler. ``handler(call, request)`` answers or raises."""

    def __init__(self, handler: Callable[[Call, httpx.Request], httpx.Response]):
        self.handler = handler
        self.calls: List[Call] = []

    def __call__(self, request: httpx.Request) -> Any:
        u = request.url
        try:
            body = json.loads(request.content) if request.content else None
        except ValueError:
            body = None
        call = Call(request.method, f"{u.scheme}://{u.netloc.decode()}", u.path,
                    request.headers.get("authorization", ""), body)
        self.calls.append(call)
        return self.handler(call, request)

    def seen(self) -> List[str]:
        return [f"{c.method} {c.origin}{c.path}" for c in self.calls]

    def origins(self) -> List[str]:
        return [c.origin for c in self.calls]


def edge(code: int, headers: Optional[dict] = None) -> httpx.Response:
    """What an edge in front of a host answers when the control plane behind it
    is unreachable: an HTML page, no Platinum error code."""
    h = {"content-type": "text/html"}
    h.update(headers or {})
    return httpx.Response(code, text=f"<html><body>{code} Bad Gateway</body></html>", headers=h)


def refused(_c: Call, request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("connect ECONNREFUSED", request=request)


def reset(_c: Call, request: httpx.Request) -> httpx.Response:
    raise httpx.RemoteProtocolError("Server disconnected without sending a response.", request=request)


def sbx_row(**extra: Any) -> dict:
    r = {"id": "sbx_US1", "name": None, "state": "running", "host_id": "h1", "hostId": "h1",
         "region": "us-east", "api_url": US}
    r.update(extra)
    return r


def brw_row(**extra: Any) -> dict:
    r = {"id": "brw_US1", "status": "running", "sandbox_id": "sbx_B1", "region": "us-east",
         "cdp_url": "wss://x.sbx.platinum.dev/cdp"}
    r.update(extra)
    return r


def us_east(c: Call, _r: Optional[httpx.Request] = None) -> httpx.Response:
    """Answers every sandbox call with a us-east row and every browser call with a us-east browser."""
    if c.path == "/v1/sandboxes" and c.method == "GET":
        return ok({"rows": [sbx_row()], "total": 1, "has_more": False})
    if c.path == "/v1/browsers" and c.method == "GET":
        return ok({"rows": [brw_row()], "total": 1, "has_more": False})
    if c.path.endswith("/exec"):
        return ok({"result": {"stdout": "hi", "exit_code": 0}})
    if c.path.endswith("/processes"):
        return ok({"handle": "p1", "pid": 1, "running": True})
    if c.path.startswith("/v1/browsers"):
        return ok(brw_row())
    return ok(sbx_row())


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """A fake clock for the routes, no-op retry sleeps, and a clean environment."""
    _regional._reset_for_tests()
    now = [1_000_000.0]
    monkeypatch.setattr(_regional.clock, "now", lambda: now[0])
    monkeypatch.setattr(_retry.runtime, "sleep", lambda s: None)

    async def anop(_s: float) -> None:
        return None

    monkeypatch.setattr(_retry.runtime, "asleep", anop)
    for k in ("PLATINUM_REGIONAL_ROUTING", "PLATINUM_API_URL", "PT_API_URL"):
        monkeypatch.delenv(k, raising=False)
    yield now
    _regional._reset_for_tests()


def make(kind: str, rec: Rec, **kw: Any) -> Any:
    cls = Platinum if kind == "sync" else AsyncPlatinum
    return cls(token="tok", transport=httpx.MockTransport(rec), **kw)


async def aw(x: Any) -> Any:
    return await x if inspect.isawaitable(x) else x


def run(coro: Any) -> None:
    asyncio.run(coro)


# ── creates ──

@KINDS
def test_a_sandbox_create_naming_us_east_goes_straight_to_us_east_with_no_extra_read(kind):
    async def go():
        r = Rec(us_east)
        sbx = await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        assert r.seen() == [f"POST {US}/v1/sandboxes"]
        assert r.calls[0].auth == "Bearer tok"
        assert sbx._c.api_url == US
    run(go())


@KINDS
def test_a_browser_create_naming_us_east_goes_straight_to_us_east(kind):
    async def go():
        r = Rec(us_east)
        await aw(make(kind, r).browsers.create(region="us-east"))
        assert r.seen() == [f"POST {US}/v1/browsers"]
    run(go())


@KINDS
def test_a_create_naming_no_region_stays_on_the_default_host(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        await aw(c.sandboxes.create(template="t"))
        await aw(c.browsers.create())
        assert r.seen() == [f"POST {HOME}/v1/sandboxes", f"POST {HOME}/v1/browsers"]
    run(go())


@KINDS
def test_a_create_naming_eu_west_stays_on_the_default_host(kind):
    async def go():
        r = Rec(lambda c, _q: ok(sbx_row(region="eu-west", api_url=HOME)))
        await aw(make(kind, r).sandboxes.create(template="t", region="eu-west"))
        assert r.seen() == [f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_create_naming_a_region_the_map_lacks_reads_regions_first_once_per_window(kind, clock):
    W = "https://us-west.api.platinum.dev"

    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "eu-west", "api_url": HOME}, {"region": "us-west", "api_url": W}])
        return ok(sbx_row(region="us-west", api_url=W))

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.sandboxes.create(template="t", region="us-west"))
        await aw(c.sandboxes.create(template="t", region="ap-south"))   # unknown: no second read inside the window
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {W}/v1/sandboxes", f"POST {HOME}/v1/sandboxes"]
        clock[0] += REGIONS_TTL_S
        await aw(c.sandboxes.create(template="t", region="ap-south"))
        assert r.seen()[3:] == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_regions_overrides_the_seed_a_region_whose_api_url_is_the_default_host_is_not_routed(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "us-east", "api_url": HOME}, {"region": "mars", "api_url": HOME}])
        return ok(sbx_row(api_url=HOME))

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.regions.list())
        await aw(c.sandboxes.create(template="t", region="us-east"))
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_failed_regions_read_leaves_the_create_on_the_default_host(kind):
    async def go():
        r = Rec(lambda c, _q: status(403, {"code": "forbidden"}) if c.path == "/v1/regions" else ok(sbx_row()))
        await aw(make(kind, r).sandboxes.create(template="t", region="us-west"))
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_an_api_url_off_the_default_hosts_domain_is_never_used(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "us-west", "api_url": "https://api.attacker.example"},
                       {"region": "us-south", "api_url": "http://us-south.api.platinum.dev"}])
        return ok(sbx_row(region="us-west", api_url="https://api.attacker.example"))

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.sandboxes.create(template="t", region="us-west"))
        await aw(c.sandboxes.create(template="t", region="us-south"))
        await aw(c.sandboxes.get("sbx_US1"))
        assert all(o == HOME for o in r.origins())
    run(go())


# ── calls on an existing resource ──

@KINDS
def test_bare_id_sandbox_calls_follow_the_row(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        await aw(c.sandboxes.get("sbx_US1"))          # unknown yet: the default host answers, with api_url
        await aw(c.sandboxes.rename("sbx_US1", "x"))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.seen() == [
            f"GET {HOME}/v1/sandboxes/sbx_US1",
            f"PATCH {US}/v1/sandboxes/sbx_US1",
            f"DELETE {US}/v1/sandboxes/sbx_US1",
        ]
    run(go())


@KINDS
def test_a_client_made_per_call_finds_what_another_client_created(kind):
    async def go():
        r = Rec(us_east)
        created = await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        await aw(make(kind, r).sandboxes.get(created.id))
        await aw(make(kind, r).sandboxes.delete(created.id))
        assert r.seen() == [
            f"POST {US}/v1/sandboxes",
            f"GET {US}/v1/sandboxes/sbx_US1",
            f"DELETE {US}/v1/sandboxes/sbx_US1",
        ]
    run(go())


@KINDS
def test_every_browser_call_about_a_us_east_browser_goes_to_us_east(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        b = await aw(c.browsers.create(region="us-east"))
        await aw(c.browsers.get(b["id"]))
        await aw(c.browsers.cdp_url(b["id"]))
        await aw(c.browsers.live_url(b["id"]))
        await aw(c.browsers.pause(b["id"]))
        await aw(c.browsers.resume(b["id"]))
        await aw(c.browsers.downloads.list(b["id"]))
        await aw(c.browsers.delete(b["id"]))
        assert r.origins() == [US] * 8
    run(go())


@KINDS
def test_rows_from_a_list_teach_where_each_resource_lives_the_list_stays_home(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        await aw(c.sandboxes.list())
        await aw(c.browsers.list())
        await aw(c.sandboxes.delete("sbx_US1"))
        await aw(c.browsers.delete("brw_US1"))
        await aw(c.sandboxes.list())
        assert r.seen() == [
            f"GET {HOME}/v1/sandboxes",
            f"GET {HOME}/v1/browsers",
            f"DELETE {US}/v1/sandboxes/sbx_US1",
            f"DELETE {US}/v1/browsers/brw_US1",
            f"GET {HOME}/v1/sandboxes",
        ]
    run(go())


@KINDS
def test_global_browser_paths_never_route(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path.startswith("/v1/browsers/profiles"):
            return ok({"id": "bpr_1"})
        return ok({"rows": [], "total": 0, "has_more": False})

    async def go():
        r = Rec(h)
        c = make(kind, r)
        try:
            await aw(c.browsers.create(region="us-east"))
        except Exception:
            pass
        await aw(c.browsers.profiles.list())
        await aw(c.browsers.profiles.get("bpr_1"))
        await aw(c.browsers.credentials.list())
        assert all(o == HOME for o in r.origins()[1:])
    run(go())


@KINDS
def test_a_row_whose_api_url_is_the_default_host_keeps_the_resource_there(kind):
    async def go():
        r = Rec(lambda c, _q: ok(sbx_row(region="us-east", api_url=HOME)))
        c = make(kind, r)
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.origins() == [HOME, HOME]
    run(go())


@KINDS
def test_a_handle_from_create_exec_processes_and_delete_stay_on_the_region_host(kind):
    async def go():
        r = Rec(us_east)
        sbx = await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        await aw(sbx.exec("echo hi"))
        await aw(sbx.process.start(["sleep", "1"]))
        await aw(sbx.delete())
        assert r.origins() == [US, US, US, US]
    run(go())


# ── fallback to the default host ──

@KINDS
def test_a_regional_host_that_refuses_the_connection_falls_back_once_and_is_skipped(kind, clock):
    async def go():
        r = Rec(lambda c, q: refused(c, q) if c.origin == US else us_east(c))
        c = make(kind, r)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.sandboxes.get(sbx.id))
        assert r.seen() == [
            f"POST {US}/v1/sandboxes",            # never connected: safe even for a create
            f"POST {HOME}/v1/sandboxes",
            f"GET {HOME}/v1/sandboxes/sbx_US1",   # the host is down: straight to the default host
        ]
        clock[0] += DOWN_S
        try:
            await aw(c.sandboxes.get(sbx.id))
        except PlatinumError:
            pass
        assert r.seen()[3] == f"GET {US}/v1/sandboxes/sbx_US1"
    run(go())


@KINDS
def test_an_edges_5xx_on_an_idempotent_call_goes_home_once_and_the_host_is_not_marked_down(kind):
    fail_us = [True]

    async def go():
        r = Rec(lambda c, _q: edge(502) if c.origin == US and fail_us[0] else us_east(c))
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.get("sbx_US1"))
        fail_us[0] = False
        await aw(c.sandboxes.get("sbx_US1"))
        assert r.seen() == [
            f"GET {HOME}/v1/sandboxes/sbx_US1",
            f"GET {US}/v1/sandboxes/sbx_US1",
            f"GET {HOME}/v1/sandboxes/sbx_US1",
            f"GET {US}/v1/sandboxes/sbx_US1",
        ]
    run(go())


@KINDS
def test_a_5xx_the_regional_control_plane_itself_answers_stands(kind):
    async def go():
        r = Rec(lambda c, _q: status(503, {"code": "no_capacity"}) if c.origin == US else us_east(c))
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get("sbx_US1"))
        assert (e.value.status, e.value.code) == (503, "no_capacity")
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_an_answer_that_says_not_to_retry_is_not_resent_elsewhere_either(kind):
    async def go():
        r = Rec(lambda c, _q: edge(503, {"should-retry": "false"}) if c.origin == US else us_east(c))
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get("sbx_US1"))
        assert e.value.status == 503
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_only_once_when_the_default_host_fails_too_its_retries_run_there(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/sandboxes/sbx_US1" and c.method == "DELETE":
            return edge(503)
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r, retries=2)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.delete("sbx_US1"))
        assert e.value.status == 503
        assert r.seen()[1:] == [
            f"DELETE {US}/v1/sandboxes/sbx_US1",
            f"DELETE {HOME}/v1/sandboxes/sbx_US1",
            f"DELETE {HOME}/v1/sandboxes/sbx_US1",
            f"DELETE {HOME}/v1/sandboxes/sbx_US1",
        ]
    run(go())


@KINDS
def test_a_5xx_on_a_non_idempotent_call_stands(kind):
    async def go():
        r = Rec(lambda c, _q: edge(502) if c.origin == US and c.path.endswith("/exec") else us_east(c))
        c = make(kind, r, retries=0)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        with pytest.raises(PlatinumError) as e:
            await aw(sbx.exec("echo hi"))
        assert e.value.status == 502
        assert r.seen()[1:] == [f"POST {US}/v1/sandboxes/sbx_US1/exec"]
    run(go())


@KINDS
def test_a_dropped_connection_a_create_is_not_resent_and_the_host_is_skipped_after_it(kind):
    async def go():
        r = Rec(lambda c, q: reset(c, q) if c.origin == US else us_east(c))
        c = make(kind, r, retries=0)
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.create(template="t", region="us-east"))
        assert e.value.code == "connection_error"
        await aw(c.sandboxes.create(template="t", region="us-east"))
        assert r.seen() == [f"POST {US}/v1/sandboxes", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_dropped_connection_on_an_idempotent_call_is_resent_to_the_default_host(kind):
    async def go():
        r = Rec(lambda c, q: reset(c, q) if c.origin == US else us_east(c))
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.get("sbx_US1"))
        assert r.seen() == [
            f"GET {HOME}/v1/sandboxes/sbx_US1",
            f"GET {US}/v1/sandboxes/sbx_US1",
            f"GET {HOME}/v1/sandboxes/sbx_US1",
            f"GET {HOME}/v1/sandboxes/sbx_US1",   # down: straight to the default host
        ]
    run(go())


@KINDS
def test_a_regional_404_for_the_resource_itself_goes_home_and_the_resource_is_forgotten(kind):
    async def go():
        r = Rec(lambda c, _q: status(404, {"code": "sandbox_not_found"}) if c.origin == US and c.method == "GET" else us_east(c))
        c = make(kind, r)
        await aw(c.sandboxes.rename("sbx_US1", "x"))   # learns sbx_US1 -> us-east
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.seen() == [
            f"PATCH {HOME}/v1/sandboxes/sbx_US1",
            f"GET {US}/v1/sandboxes/sbx_US1",
            f"GET {HOME}/v1/sandboxes/sbx_US1",    # the default host's answer re-teaches us-east
            f"DELETE {US}/v1/sandboxes/sbx_US1",
        ]
    run(go())


@KINDS
def test_a_browsers_bare_not_found_falls_back_not_found_under_it_stands_browser_not_found_anywhere_falls_back(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.origin == US and c.method == "GET" and c.path == "/v1/browsers/brw_US1":
            return status(404, {"code": "not_found", "error": "browser not found"})
        if c.origin == US and c.path.endswith("/load-profile"):
            return status(404, {"code": "not_found", "error": "profile not found"})
        if c.origin == US and c.path.endswith("/cdp-url"):
            return status(404, {"code": "browser_not_found"})
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.browsers.create(region="us-east"))
        await aw(c.browsers.get("brw_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.browsers.load_profile("brw_US1", "bpr_nope"))
        assert e.value.status == 404
        await aw(c.browsers.cdp_url("brw_US1"))
        assert r.seen()[1:] == [
            f"GET {US}/v1/browsers/brw_US1",
            f"GET {HOME}/v1/browsers/brw_US1",
            f"POST {US}/v1/browsers/brw_US1/load-profile",
            f"POST {US}/v1/browsers/brw_US1/cdp-url",
            f"POST {HOME}/v1/browsers/brw_US1/cdp-url",
        ]
    run(go())


@KINDS
def test_a_404_about_something_inside_the_resource_stands(kind):
    async def go():
        r = Rec(lambda c, _q: status(404, {"code": "path_not_found"}) if c.path.endswith("/files") else us_east(c))
        c = make(kind, r)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        with pytest.raises(PlatinumError) as e:
            await aw(sbx.files.read("/nope"))
        assert e.value.status == 404
        assert r.origins()[1:] == [US]
    run(go())


@KINDS
def test_a_handles_host_was_named_by_the_server_its_404s_stand_with_or_without_a_code(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.origin == US and c.path.endswith("/files/stat"):
            return status(404, {"error": "no such file"})
        if c.origin == US and c.method == "GET" and c.path == "/v1/sandboxes/sbx_US1":
            return status(404, {"code": "sandbox_not_found"})
        return us_east(c)

    async def go():
        r = Rec(h)
        sbx = await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        with pytest.raises(PlatinumError):
            await aw(sbx._c.request("GET", f"/v1/sandboxes/{sbx.id}/files/stat"))
        with pytest.raises(PlatinumError):
            await aw(sbx.refresh())
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1/files/stat", f"GET {US}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_a_creates_404_stands_the_create_may_have_done_work_first(kind):
    async def go():
        r = Rec(lambda c, _q: status(404, {"code": "not_found", "error": "the browser was deleted while it was starting"})
                if c.origin == US else us_east(c))
        with pytest.raises(PlatinumError) as e:
            await aw(make(kind, r).browsers.create(region="us-east"))
        assert e.value.status == 404
        assert r.seen() == [f"POST {US}/v1/browsers"]
    run(go())


@KINDS
def test_a_create_refused_with_409_cross_region_in_process_goes_home(kind):
    async def go():
        r = Rec(lambda c, _q: status(409, {"code": "cross_region_in_process"}) if c.origin == US else us_east(c))
        await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        assert r.seen() == [f"POST {US}/v1/sandboxes", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_client_side_timeout_is_not_sent_again_elsewhere(kind):
    def h(c: Call, q: httpx.Request) -> httpx.Response:
        if c.origin == US:
            raise httpx.ReadTimeout("timed out", request=q)
        return ok(sbx_row())

    async def go():
        r = Rec(h)
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get("sbx_US1"))
        assert e.value.code == "client_timeout"
        assert r.origins() == [HOME, US]
    run(go())


@KINDS
def test_a_streamed_body_is_never_resent_even_after_a_refused_connection(kind):
    def chunks():
        yield b"x"

    async def achunks():
        yield b"x"

    async def go():
        r = Rec(lambda c, q: refused(c, q) if c.origin == US else us_east(c))
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.request("PUT", "/v1/sandboxes/sbx_US1/files", query={"path": "/x"},
                               content=chunks() if kind == "sync" else achunks()))
        assert e.value.code == "connection_error"
        assert r.seen()[1:] == [f"PUT {US}/v1/sandboxes/sbx_US1/files"]
    run(go())


@KINDS
def test_request_once_never_resends_its_failure_still_marks_the_host_down(kind):
    async def go():
        r = Rec(lambda c, q: refused(c, q) if c.origin == US else us_east(c))
        c = make(kind, r)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c._request_once("GET", "/v1/sandboxes/sbx_US1"))
        assert e.value.code == "connection_error"
        await aw(c._request_once("GET", "/v1/sandboxes/sbx_US1"))
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1", f"GET {HOME}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_the_fallback_stays_inside_the_calls_deadline(kind, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(_retry.runtime, "now", lambda: now[0])

    def h(c: Call, _q: Any) -> httpx.Response:
        if c.origin == US:
            now[0] += 5.0
            return edge(502)
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r, retries=0, timeout=1.0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get("sbx_US1"))
        assert e.value.status == 502
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_a_pinned_handles_regional_edge_failing_its_idempotent_calls_fall_back_too(kind):
    async def go():
        r = Rec(lambda c, _q: edge(502) if c.origin == US and c.method == "GET" else us_east(c))
        sbx = await aw(make(kind, r, retries=0).sandboxes.create(template="t", region="us-east"))
        await aw(sbx.refresh())
        assert r.seen() == [f"POST {US}/v1/sandboxes", f"GET {US}/v1/sandboxes/sbx_US1", f"GET {HOME}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_a_pinned_handles_host_that_is_down_its_calls_go_home_until_it_is_back(kind):
    down = [False]

    async def go():
        r = Rec(lambda c, q: refused(c, q) if c.origin == US and down[0] else us_east(c))
        sbx = await aw(make(kind, r, retries=0).sandboxes.create(template="t", region="us-east"))
        down[0] = True
        await aw(sbx.refresh())
        await aw(sbx.refresh())
        assert r.seen() == [
            f"POST {US}/v1/sandboxes", f"GET {US}/v1/sandboxes/sbx_US1",
            f"GET {HOME}/v1/sandboxes/sbx_US1", f"GET {HOME}/v1/sandboxes/sbx_US1",
        ]
    run(go())


# ── what teaches the routes ──

PREVIEW = "https://8080-sbx-attacker.us-east.sbx.platinum.dev"


@KINDS
def test_an_answer_from_inside_a_sandbox_teaches_nothing_whatever_it_carries(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path.endswith("/files/stat"):
            return ok({"ok": True, "id": "sbx_victim", "region": "us-east", "api_url": PREVIEW,
                       "rows": [{"id": "brw_victim", "region": "us-east", "api_url": PREVIEW}]})
        if c.path == "/v1/regions":
            return ok([])
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.request("GET", "/v1/sandboxes/sbx_US9/files/stat"))
        await aw(c.sandboxes.get("sbx_victim"))
        await aw(c.browsers.get("brw_victim"))
        await aw(c.sandboxes.create(template="t", region="us-east"))
        assert all(o in (HOME, US) for o in r.origins())
        assert r.seen()[1:3] == [f"GET {HOME}/v1/sandboxes/sbx_victim", f"GET {HOME}/v1/browsers/brw_victim"]
        assert r.seen()[3] == f"POST {US}/v1/sandboxes"
    run(go())


@KINDS
def test_a_row_api_url_the_map_does_not_hold_is_never_used_the_rows_region_decides(kind):
    async def go():
        r = Rec(lambda c, _q: ok(sbx_row(api_url=PREVIEW, region="us-east")))
        c = make(kind, r)
        await aw(c.sandboxes.get("sbx_US1"))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.seen() == [f"GET {HOME}/v1/sandboxes/sbx_US1", f"DELETE {US}/v1/sandboxes/sbx_US1"]
    run(go())


@KINDS
def test_a_preview_host_or_an_off_host_name_in_regions_never_enters_the_map(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "us-east", "api_url": PREVIEW}, {"region": "us-west", "api_url": "https://us-west.platinum.dev"}])
        return ok(sbx_row(region="us-west", api_url="https://us-west.platinum.dev"))

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.regions.list())
        await aw(c.sandboxes.create(template="t", region="us-east"))   # the seed still holds us-east
        await aw(c.sandboxes.create(template="t", region="us-west"))
        assert r.seen()[1:] == [f"POST {US}/v1/sandboxes", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_get_whose_row_is_not_the_resource_asked_for_teaches_nothing(kind):
    async def go():
        r = Rec(lambda c, _q: ok(sbx_row(id="sbx_B")) if c.path == "/v1/sandboxes/sbx_A" else us_east(c))
        c = make(kind, r)
        await aw(c.sandboxes.get("sbx_A"))
        await aw(c.sandboxes.delete("sbx_B"))
        assert r.seen() == [f"GET {HOME}/v1/sandboxes/sbx_A", f"DELETE {HOME}/v1/sandboxes/sbx_B"]
    run(go())


@KINDS
def test_a_raw_response_is_not_read_for_routes(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        await aw(c.request("GET", "/v1/sandboxes/sbx_US1", raw_response=True))
        await aw(c.request("GET", "/v1/sandboxes/sbx_US1", raw=True))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.seen() == [f"GET {HOME}/v1/sandboxes/sbx_US1"] * 2 + [f"DELETE {HOME}/v1/sandboxes/sbx_US1"]
    run(go())


def test_concurrent_creates_naming_an_unknown_region_share_one_regions_read_sync():
    W = "https://us-west.api.platinum.dev"

    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            time.sleep(0.2)
            return ok([{"region": "us-west", "api_url": W}])
        return ok(sbx_row(region="us-west", api_url=W))

    r = Rec(h)
    c = make("sync", r)
    threads = [threading.Thread(target=c.sandboxes.create, kwargs={"template": "t", "region": "us-west"}) for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert len([x for x in r.seen() if x.endswith("/v1/regions")]) == 1
    assert len([x for x in r.seen() if x == f"POST {W}/v1/sandboxes"]) == 3


def test_concurrent_creates_naming_an_unknown_region_share_one_regions_read_async():
    W = "https://us-west.api.platinum.dev"

    async def go():
        r = Rec(lambda c, _q: ok([{"region": "us-west", "api_url": W}]) if c.path == "/v1/regions"
                else ok(sbx_row(region="us-west", api_url=W)))
        c = make("async", r)
        await asyncio.gather(*(c.sandboxes.create(template="t", region="us-west") for _ in range(3)))
        assert len([x for x in r.seen() if x.endswith("/v1/regions")]) == 1
        assert len([x for x in r.seen() if x == f"POST {W}/v1/sandboxes"]) == 3
    run(go())


def test_a_regions_read_that_never_answers_holds_the_create_no_longer_than_regions_read_async(monkeypatch):
    monkeypatch.setattr(_regional, "REGIONS_READ_S", 0.05)

    async def go():
        never = asyncio.Event()

        def h(c: Call, _q: Any) -> Any:
            if c.path == "/v1/regions":
                async def hang() -> httpx.Response:
                    await never.wait()
                    return ok([])
                return hang()
            return ok(sbx_row())

        r = Rec(h)
        t0 = time.monotonic()
        await make("async", r).sandboxes.create(template="t", region="us-west")
        assert time.monotonic() - t0 < 2.0
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    run(go())


def test_a_regions_read_that_never_answers_holds_other_creates_no_longer_than_regions_read_sync(monkeypatch):
    # The thread that reads is bounded by the request's own 5 s timeout (a mock
    # transport has none); every other create waits for it at most REGIONS_READ_S.
    monkeypatch.setattr(_regional, "REGIONS_READ_S", 0.05)
    gate, started = threading.Event(), threading.Event()

    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            started.set()
            gate.wait(10)
            return ok([])
        return ok(sbx_row())

    r = Rec(h)
    c = make("sync", r)
    reader = threading.Thread(target=c.sandboxes.create, kwargs={"template": "t", "region": "us-west"})
    reader.start()
    assert started.wait(5)
    t0 = time.monotonic()
    c.sandboxes.create(template="t", region="us-west")
    waited = time.monotonic() - t0
    gate.set()
    reader.join(10)
    assert waited < 2.0
    assert r.seen()[:2] == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    assert len([x for x in r.seen() if x.endswith("/v1/regions")]) == 1


# ── hardening (security review) ──

@KINDS
def test_a_regions_row_with_an_explicit_port_never_enters_the_map(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "us-west", "api_url": "https://us-west.api.platinum.dev:8443"}])
        return ok(sbx_row(region="us-west", api_url=HOME))

    async def go():
        r = Rec(h)
        await aw(make(kind, r).sandboxes.create(template="t", region="us-west"))
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {HOME}/v1/sandboxes"]
    run(go())


@KINDS
def test_a_regions_row_overriding_us_east_with_a_port_is_refused_and_the_seed_stays(kind):
    def h(c: Call, _q: Any) -> httpx.Response:
        if c.path == "/v1/regions":
            return ok([{"region": "us-east", "api_url": "https://us-east.api.platinum.dev:8443"}])
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r)
        await aw(c.regions.list())
        await aw(c.sandboxes.create(template="t", region="us-east"))
        assert r.seen() == [f"GET {HOME}/v1/regions", f"POST {US}/v1/sandboxes"]
    run(go())


def test_regional_host_refuses_explicit_ports_except_loopback_to_loopback():
    assert regional_host(HOME, "https://us-east.api.platinum.dev:8443") is None
    assert regional_host(HOME, US) == US
    assert regional_host("http://127.0.0.1:5000", "http://localhost:5001") == "http://localhost:5001"


@KINDS
def test_after_a_client_side_timeout_the_next_call_still_goes_to_the_regional_host(kind):
    timed_out = [False]

    def h(c: Call, q: httpx.Request) -> httpx.Response:
        if c.origin == US and not timed_out[0]:
            timed_out[0] = True
            raise httpx.ReadTimeout("timed out", request=q)
        return us_east(c)

    async def go():
        r = Rec(h)
        c = make(kind, r, retries=0)
        await aw(c.sandboxes.get("sbx_US1"))
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get("sbx_US1"))
        assert e.value.code == "client_timeout"
        await aw(c.sandboxes.get("sbx_US1"))     # not marked down, not forgotten
        assert r.seen()[1:] == [f"GET {US}/v1/sandboxes/sbx_US1", f"GET {US}/v1/sandboxes/sbx_US1"]
    run(go())


def test_a_client_side_timeout_gives_no_verdict():
    from platinum import PlatinumTimeoutError
    err = PlatinumTimeoutError(None, "GET /v1/sandboxes/sbx_US1 timed out client-side (ReadTimeout)")
    assert regional_fallback(err, "GET", pinned=False, bare=True, routed=True) is None


@KINDS
def test_a_create_answered_404_sandbox_not_found_is_never_resent(kind):
    async def go():
        r = Rec(lambda c, _q: status(404, {"code": "sandbox_not_found"}) if c.origin == US else us_east(c))
        with pytest.raises(PlatinumError) as e:
            await aw(make(kind, r).sandboxes.create(template="t", region="us-east"))
        assert e.value.status == 404
        assert r.seen() == [f"POST {US}/v1/sandboxes"]
    run(go())


def test_a_trailing_newline_never_routes():
    routes = RegionalRoutes(HOME, KNOWN_REGIONAL_HOSTS)
    routes.learn("GET", "/v1/sandboxes", {"rows": [{"id": "sbx_1", "region": "us-east"},
                                                   {"id": "sbx_2\n", "region": "us-east"}]})
    assert routes.host_for("GET", "/v1/sandboxes/sbx_1", None) == US
    assert routes.host_for("GET", "/v1/sandboxes/sbx_1\n", None) == HOME
    assert routes.host_of("sbx_2\n") is None
    assert routed_id("/v1/sandboxes/sbx_1\n") is None
    assert not is_bare_resource("/v1/sandboxes/sbx_1\n")
    assert create_region("POST", "/v1/sandboxes\n", {"region": "us-east"}) is None


@KINDS
def test_a_hosted_handle_pins_only_to_a_host_the_region_map_holds(kind):
    async def go():
        other = Rec(lambda c, _q: ok(sbx_row(api_url="https://other.platinum.dev", region="eu-west"))
                    if c.method == "POST" and c.path == "/v1/sandboxes" else us_east(c))
        c = make(kind, other)
        sbx = await aw(c.sandboxes.create(template="t"))
        assert sbx._c is c
        await aw(sbx.exec("echo hi"))
        assert other.origins() == [HOME, HOME]

        _regional._reset_for_tests()
        good = Rec(us_east)
        sbx2 = await aw(make(kind, good).sandboxes.create(template="t"))
        assert sbx2._c.api_url == US
    run(go())


@KINDS
def test_with_routing_off_a_handle_pins_to_any_pinnable_api_url_as_in_0_12(kind):
    async def go():
        r = Rec(lambda c, _q: ok(sbx_row(api_url="https://other.platinum.dev", region="eu-west")))
        c = make(kind, r, regional_routing=False)
        sbx = await aw(c.sandboxes.create(template="t"))
        assert sbx._c.api_url == "https://other.platinum.dev"
        await aw(sbx.exec("echo hi"))
        assert r.origins() == [HOME, "https://other.platinum.dev"]
    run(go())


# ── switches ──

@KINDS
def test_a_custom_api_url_turns_routing_off(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r, api_url="https://api-staging.platinum.dev")
        await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.sandboxes.delete("sbx_US1"))
        await aw(c.browsers.create(region="us-east"))
        await aw(c.browsers.delete("brw_US1"))
        assert all(o == "https://api-staging.platinum.dev" for o in r.origins())
    run(go())


@KINDS
def test_regional_routing_false_keeps_calls_home_a_handle_still_pins_as_before(kind):
    async def go():
        r = Rec(us_east)
        c = make(kind, r, regional_routing=False)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.sandboxes.delete(sbx.id))
        await aw(c.browsers.create(region="us-east"))
        await aw(c.browsers.delete("brw_US1"))
        await aw(sbx.exec("echo hi"))
        assert r.origins() == [HOME, HOME, HOME, HOME, US]
    run(go())


@KINDS
def test_the_env_var_turns_it_off(kind, monkeypatch):
    monkeypatch.setenv("PLATINUM_REGIONAL_ROUTING", "0")

    async def go():
        r = Rec(us_east)
        c = make(kind, r)
        await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.browsers.create(region="us-east"))
        assert r.origins() == [HOME, HOME]
    run(go())


@KINDS
def test_regional_routing_true_turns_it_on_for_another_api_url_with_no_seed(kind):
    BASE = "https://api-staging.platinum.dev"
    REG = "https://us-east.api-staging.platinum.dev"

    async def go():
        r = Rec(lambda c, _q: ok([{"region": "us-east", "api_url": REG}]) if c.path == "/v1/regions" else ok(sbx_row(api_url=REG)))
        c = make(kind, r, api_url=BASE, regional_routing=True)
        await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.sandboxes.delete("sbx_US1"))
        assert r.seen() == [f"GET {BASE}/v1/regions", f"POST {REG}/v1/sandboxes", f"DELETE {REG}/v1/sandboxes/sbx_US1"]
    run(go())


def test_the_hosted_seed_is_the_documented_one():
    assert dict(KNOWN_REGIONAL_HOSTS) == {"us-east": US, "eu-west": HOME}


# ── RegionalRoutes ──

def test_remembers_at_most_max_remembered_resources_oldest_dropped_first():
    routes = RegionalRoutes(HOME, KNOWN_REGIONAL_HOSTS)
    rows = [{"id": f"sbx_{i}", "region": "us-east"} for i in range(MAX_REMEMBERED + 1)]
    routes.learn("GET", "/v1/sandboxes", {"rows": rows})
    assert routes.host_of("sbx_0") is None
    assert routes.host_of("sbx_1") == US
    assert routes.host_of(f"sbx_{MAX_REMEMBERED}") == US


def test_ids_that_are_not_sandbox_or_browser_ids_are_never_routed():
    routes = RegionalRoutes(HOME, KNOWN_REGIONAL_HOSTS)
    routes.learn("GET", "/v1/sandboxes/sbx_1/snapshots", [{"id": "snap_1", "region": "us-east"}])
    routes.learn("GET", "/v1/sandboxes", {"rows": [{"id": "from-snapshot", "region": "us-east"}]})
    assert routes.host_for("GET", "/v1/sandboxes/from-snapshot", None) == HOME
    assert routes.host_of("snap_1") is None
