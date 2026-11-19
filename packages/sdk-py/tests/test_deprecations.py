"""The deprecated ``type`` (create) and ``name`` (snapshot) parameters, the
removed ``warm`` attribute, and ``Sandbox.set_env``, sync and async."""

import asyncio
import json
import warnings

import httpx
import pytest

from platinum import AsyncPlatinum, AsyncSandbox, Platinum, Sandbox


def _recorder(response):
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
        return httpx.Response(200, json=response)

    return calls, handler


CREATED = {"id": "sbx_1", "state": "provisioning", "host_id": "h", "warm": True}


def test_create_type_warns_and_is_not_sent():
    calls, handler = _recorder(CREATED)
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler))
    with pytest.warns(DeprecationWarning, match="type"):
        sbx = pt.sandboxes.create(template="t", type="ephemeral", auto_stop_minutes=5)
    assert calls[0][2] == {"template": "t", "auto_stop_minutes": 5}
    assert not hasattr(sbx, "warm")


def test_create_without_type_does_not_warn():
    calls, handler = _recorder(CREATED)
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler))
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        pt.sandboxes.create(template="t")
    assert "type" not in calls[0][2]


def test_async_create_type_warns_and_is_not_sent():
    calls, handler = _recorder(CREATED)

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler)) as pt:
            with pytest.warns(DeprecationWarning, match="type"):
                sbx = await pt.sandboxes.create(template="t", type="persistent")
            assert not hasattr(sbx, "warm")

    asyncio.run(go())
    assert calls[0][2] == {"template": "t"}


def test_snapshot_name_warns_and_is_not_sent():
    calls, handler = _recorder({"snapshot_id": "snap_1"})
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler))
    with pytest.warns(DeprecationWarning, match="name"):
        Sandbox(pt, "sbx_1").snapshot(name="before", clear_tmp=True)
    assert calls[0][1] == "/v1/sandboxes/sbx_1/snapshot"
    assert calls[0][2] == {"clear_tmp": True}


def test_async_snapshot_name_warns_and_is_not_sent():
    calls, handler = _recorder({"snapshot_id": "snap_1"})

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler)) as pt:
            with pytest.warns(DeprecationWarning, match="name"):
                await AsyncSandbox(pt, "sbx_1").snapshot(name="before")

    asyncio.run(go())
    assert calls[0][2] == {}


RECEIPT = {"id": "sbx_1", "env_var_keys": ["KEEP"], "applies": "next_exec", "detail": "new commands see it now"}


def test_set_env_patches_env_with_removals():
    calls, handler = _recorder(RECEIPT)
    pt = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler))
    assert Sandbox(pt, "sbx_1").set_env({"KEEP": "v", "REMOVE": None}) == RECEIPT
    assert calls == [("PATCH", "/v1/sandboxes/sbx_1/env", {"env": {"KEEP": "v", "REMOVE": None}})]


def test_async_set_env_patches_env_with_removals():
    calls, handler = _recorder(RECEIPT)

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(handler)) as pt:
            return await AsyncSandbox(pt, "sbx_1").set_env({"KEEP": "v", "REMOVE": None})

    assert asyncio.run(go()) == RECEIPT
    assert calls == [("PATCH", "/v1/sandboxes/sbx_1/env", {"env": {"KEEP": "v", "REMOVE": None}})]
