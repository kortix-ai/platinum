"""A sandbox handle talks to the control plane that OWNS the sandbox.

The API puts ``api_url`` on every sandbox object: the origin of the region's
control plane. Only that control plane may dial the sandbox's host, so the
handle pins itself to it, while the client object keeps using the global
endpoint for everything region-agnostic. On a single-region deployment
``api_url`` is absent or equal to the client's URL and nothing changes.
"""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

US = "http://us-east.example"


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
    dn = Platinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()                       # per-sandbox → the owning region
    dn.sandboxes.list()               # region-agnostic → the apex
    assert [(m, u) for m, u, _ in calls] == [
        ("POST", "http://apex/v1/sandboxes"),
        ("POST", f"{US}/v1/sandboxes/sbx_01/pause"),
        ("GET", "http://apex/v1/sandboxes"),
    ]
    assert sbx._c.api_url == US
    assert dn.api_url == "http://apex"
    # the pinned view shares the session, so the bearer travels with it
    assert calls[1][2] == "Bearer tok"


def test_connect_pins_the_same_way():
    handler, calls = _recording(api_url=US)
    dn = Platinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.connect("sbx_01")
    sbx.pause()
    assert [u for _, u, _ in calls] == ["http://apex/v1/sandboxes/sbx_01", f"{US}/v1/sandboxes/sbx_01/pause"]


def test_single_region_is_untouched():
    handler, calls = _recording()
    dn = Platinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()
    assert sbx._c is dn
    assert all(u.startswith("http://apex/") for _, u, _ in calls)


def test_for_origin_is_a_view():
    handler, _ = _recording()
    dn = Platinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler))
    assert dn._for_origin(None) is dn
    assert dn._for_origin("") is dn
    assert dn._for_origin("http://apex/") is dn
    pinned = dn._for_origin("http://elsewhere/")
    assert pinned is not dn
    assert pinned.api_url == "http://elsewhere"
    assert pinned._http is dn._http
    assert pinned.token == dn.token


def test_async_create_pins_too():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, f"{request.url.scheme}://{request.url.host}{request.url.path}"))
        body = {"id": "sbx_01", "state": "stopped"} if request.url.path.endswith("/pause") else _row(api_url=US)
        return httpx.Response(200, json=body)

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler)) as dn:
            sbx = await dn.sandboxes.create(template="t")
            await sbx.pause()
            assert sbx._c.api_url == US
            assert dn.api_url == "http://apex"

    asyncio.run(go())
    assert calls == [("POST", "http://apex/v1/sandboxes"), ("POST", f"{US}/v1/sandboxes/sbx_01/pause")]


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

    dn = Platinum(token="tok", api_url="http://apex", transport=httpx.MockTransport(handler))
    sbx = dn.sandboxes.create(template="t")
    sbx.pause()
    assert len(gets) == 2
    assert sbx.wait_state("paused", timeout=1)["state"] == "stopped"
