"""A sandbox handle talks to the control plane that OWNS the sandbox.

The API puts ``api_url`` on every sandbox object: the origin of the region's
control plane. Only that control plane may dial the sandbox's host, so the
handle pins itself to it, while the client object keeps using the global
endpoint for everything region-agnostic. On a single-region deployment
``api_url`` is absent or equal to the client's URL and nothing changes.

Fixture hosts mirror production (api.platinum.dev <-> us-east.api.platinum.dev)
on the reserved .test TLD. They were https://api.platinum.test <-> https://us-east.api.platinum.test: a
cleartext pin to an unrelated domain, which the SDK no longer hands a bearer
to (security review 2026-10-22; rule in ``platinum._pinnable_origin``, pinned
by tests/test_origin_pin.py). What each test asserts is unchanged.
"""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

US = "https://us-east.api.platinum.test"


def _row(**extra):
    r = {"id": "sbx_01", "name": None, "state": "running", "host_id": "h1", "hostId": "h1", "region": "us-east"}
    r.update(extra)
    return r


def _recording(api_url=None):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, f"{request.url.scheme}://{request.url.host}{request.url.path}", request.headers.get("authorization")))
        body = _row(api_url=api_url) if api_url else _row()
        if request.url.path.endswith("/pause"):
            body = {"id": "sbx_01", "state": "stopped"}
        return httpx.Response(200, json=body)

    return handler, calls


def test_create_pins_the_handle_and_leaves_the_client_on_the_apex():
    handler, calls = _recording(api_url=US)
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()                       # per-sandbox → the owning region
    dn.sandboxes.list()               # region-agnostic → the apex
    assert [(m, u) for m, u, _ in calls] == [
        ("POST", "https://api.platinum.test/v1/sandboxes"),
        ("POST", f"{US}/v1/sandboxes/sbx_01/pause"),
        ("GET", "https://api.platinum.test/v1/sandboxes"),
    ]
    assert sbx._c.api_url == US
    assert dn.api_url == "https://api.platinum.test"
    # the pinned view shares the session, so the bearer travels with it
    assert calls[1][2] == "Bearer tok"


def test_connect_pins_the_same_way():
    handler, calls = _recording(api_url=US)
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.connect("sbx_01")
    sbx.pause()
    assert [u for _, u, _ in calls] == ["https://api.platinum.test/v1/sandboxes/sbx_01", f"{US}/v1/sandboxes/sbx_01/pause"]


def test_single_region_is_untouched():
    handler, calls = _recording()
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()
    assert sbx._c is dn
    assert all(u.startswith("https://api.platinum.test/") for _, u, _ in calls)


def test_for_origin_is_a_view():
    handler, _ = _recording()
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    assert dn._for_origin(None) is dn
    assert dn._for_origin("") is dn
    assert dn._for_origin("https://api.platinum.test/") is dn
    pinned = dn._for_origin("https://elsewhere.platinum.test/")
    assert pinned is not dn
    assert pinned.api_url == "https://elsewhere.platinum.test"
    assert pinned._http is dn._http
    assert pinned.token == dn.token


def test_async_create_pins_too():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, f"{request.url.scheme}://{request.url.host}{request.url.path}"))
        body = {"id": "sbx_01", "state": "stopped"} if request.url.path.endswith("/pause") else _row(api_url=US)
        return httpx.Response(200, json=body)

    async def go():
        async with AsyncPlatinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler)) as dn:
            sbx = await dn.sandboxes.create(template="t")
            await sbx.pause()
            assert sbx._c.api_url == US
            assert dn.api_url == "https://api.platinum.test"

    asyncio.run(go())
    assert calls == [("POST", "https://api.platinum.test/v1/sandboxes"), ("POST", f"{US}/v1/sandboxes/sbx_01/pause")]


def test_pause_waits_until_settled():
    # pause() used to return while the sandbox was still `stopping`, so an
    # immediate resume() 409'd. It now returns once the pause has settled,
    # even against a server that ignores wait_for_state on /pause.
    gets = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/pause"):
            assert request.url.params.get("wait_for_state") == "stopped"
            return httpx.Response(200, json={"id": "sbx_01", "state": "stopping"})
        if request.method == "GET":
            gets.append(1)
            return httpx.Response(200, json=_row(state="stopping" if len(gets) < 2 else "stopped"))
        return httpx.Response(200, json=_row())

    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()
    assert len(gets) == 2
    assert sbx.wait_state("paused", timeout=1)["state"] == "stopped"


def _lifecycle_handler(calls):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(f"{request.method} {request.url.scheme}://{request.url.host}{request.url.path}")
        if request.url.path.endswith("/exec"):
            return httpx.Response(200, json={"result": {"stdout": "hi", "exit_code": 0}})
        return httpx.Response(200, json=_row(api_url=US))
    return handler


_LIFECYCLE = [
    "GET https://api.platinum.test/v1/sandboxes/sbx_01",
    f"GET {US}/v1/sandboxes/sbx_01",
    f"GET {US}/v1/sandboxes/sbx_01",
    f"POST {US}/v1/sandboxes/sbx_01/exec",
    f"DELETE {US}/v1/sandboxes/sbx_01",
]


def test_every_call_through_the_handle_reaches_the_owning_region():
    # _for_origin used to return copy.copy(self), whose namespaces (sandboxes,
    # templates, volumes, ...) were still bound to the ORIGINAL client, so
    # refresh / wait_running / wait_state / delete went to the global endpoint:
    # +120-200 ms per call for a US sandbox (measured on prod 2026-10-04).
    calls = []
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(_lifecycle_handler(calls)))
    sbx = dn.sandboxes.connect("sbx_01")
    sbx.refresh()
    sbx.wait_running(timeout=1)
    sbx.exec("echo hi")
    sbx.delete()
    assert calls == _LIFECYCLE
    assert sbx._c.sandboxes._c is sbx._c
    assert dn.api_url == "https://api.platinum.test"


def test_async_every_call_through_the_handle_reaches_the_owning_region():
    calls = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="https://api.platinum.test",
                                 transport=httpx.MockTransport(_lifecycle_handler(calls))) as dn:
            sbx = await dn.sandboxes.connect("sbx_01")
            await sbx.refresh()
            await sbx.wait_running(timeout=1)
            await sbx.exec("echo hi")
            await sbx.delete()
            assert sbx._c.sandboxes._c is sbx._c

    asyncio.run(go())
    assert calls == _LIFECYCLE


def test_one_pinned_client_per_origin():
    handler, _ = _recording(api_url=US)
    dn = Platinum(token="tok", api_url="https://api.platinum.test", transport=httpx.MockTransport(handler))
    a = dn.sandboxes.create(template="t")
    b = dn.sandboxes.connect("sbx_01")
    assert a._c is b._c
