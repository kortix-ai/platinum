"""browsers.create(cdp_access=...): sent only when given, as given, by the sync and async clients."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "cdp_access": "restricted"})
    return handler


def test_browser_create_sends_cdp_access_only_when_given():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.create(cdp_access="restricted", profile_id="bpf_1")["cdp_access"] == "restricted"
    dn.browsers.create()
    assert seen == [{"profile_id": "bpf_1", "cdp_access": "restricted"}, {}]


def test_async_browser_create_sends_cdp_access():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.create(cdp_access="restricted")
    asyncio.run(go())
    assert seen == [{"cdp_access": "restricted"}]
