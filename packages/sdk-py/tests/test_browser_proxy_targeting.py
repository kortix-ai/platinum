"""browsers.create(proxy={"type": "managed", "state", "city", "asn", "network"}): the targeting is sent
as given by the sync and async clients, and the read's exit fields come back."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

VIEW = {
    "type": "managed", "server": None, "authenticated": False, "exit_ip": "198.51.100.30", "country": "US",
    "timezone": "America/Los_Angeles", "locale": "en-US", "state": "US-CA", "city": "Los Angeles", "asn": None,
    "network": "mobile", "exit_city": "Los Angeles", "exit_region": "California", "exit_in_target": True,
}
TARGETED = {"type": "managed", "state": "US-CA", "city": "Los Angeles", "network": "mobile"}


def _handler(seen):
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "proxy": VIEW})
    return handler


def test_browser_create_sends_proxy_targeting():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    b = dn.browsers.create(proxy=TARGETED)
    dn.browsers.create(proxy={"type": "managed", "country": "US", "asn": "AS7922"})
    assert seen == [{"proxy": TARGETED}, {"proxy": {"type": "managed", "country": "US", "asn": "AS7922"}}]
    assert (b["proxy"]["exit_city"], b["proxy"]["exit_in_target"]) == ("Los Angeles", True)


def test_async_browser_create_sends_proxy_targeting():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            return await dn.browsers.create(proxy=TARGETED)
    b = asyncio.run(go())
    assert seen == [{"proxy": TARGETED}]
    assert b["proxy"]["network"] == "mobile"


def test_browser_create_sends_strict_target():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.create(proxy={"type": "managed", "country": "US", "city": "Austin", "strict_target": True})
    assert seen == [{"proxy": {"type": "managed", "country": "US", "city": "Austin", "strict_target": True}}]
