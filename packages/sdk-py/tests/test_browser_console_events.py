"""browsers.create(console_events=...): sent only when given, as given, by the sync and async clients."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "console_events": True})
    return handler


def test_browser_create_sends_console_events_only_when_given():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.create(console_events=True)["console_events"] is True
    dn.browsers.create(console_events=False)
    dn.browsers.create()
    assert seen == [{"console_events": True}, {"console_events": False}, {}]


def test_async_browser_create_sends_console_events():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.create(console_events=True)
    asyncio.run(go())
    assert seen == [{"console_events": True}]
