"""browsers.create(solve_captchas=...): sent only when given, as given, by the sync and async clients."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "solve_captchas": True})
    return handler


def test_browser_create_sends_solve_captchas_only_when_given():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.create(solve_captchas=True, profile_id="bpf_1")["solve_captchas"] is True
    dn.browsers.create()
    assert seen == [{"profile_id": "bpf_1", "solve_captchas": True}, {}]


def test_async_browser_create_sends_solve_captchas():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.create(solve_captchas=True)
    asyncio.run(go())
    assert seen == [{"solve_captchas": True}]
