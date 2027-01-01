"""browsers.live_url, revoke_live_url and handoff.*: the paths and bodies each sends, sync and async."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

EXPECTED = [
    ("POST", "/v1/browsers/brw_1/live-url", {}),
    ("POST", "/v1/browsers/brw_1/live-url", {"mode": "control", "ttl_seconds": 600}),
    ("DELETE", "/v1/browsers/brw_1/live-url/lvl_1", None),
    ("POST", "/v1/browsers/brw_1/handoff", {"instructions": "Solve the CAPTCHA", "timeout_seconds": 300, "block": "all", "mode": "drive"}),
    ("GET", "/v1/browsers/brw_1", None),
    ("POST", "/v1/browsers/brw_1/handoff/complete", {"result": "failed", "note": "no code"}),
]


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"id": "lvl_1", "mode": "view", "url": "https://platinum.dev/live#wss://x",
                                         "cdp_url": "wss://x", "expires_at": "z", "handoff": None})
    return handler


def test_live_links_and_handoff_send_what_they_name():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.live_url("brw_1")["url"] == "https://platinum.dev/live#wss://x"
    dn.browsers.live_url("brw_1", mode="control", ttl_seconds=600)
    dn.browsers.revoke_live_url("brw_1", "lvl_1")
    dn.browsers.handoff.start("brw_1", instructions="Solve the CAPTCHA", timeout_seconds=300, block="all", mode="drive")
    dn.browsers.handoff.get("brw_1")
    dn.browsers.handoff.complete("brw_1", result="failed", note="no code")
    assert seen == EXPECTED


def test_async_live_links_and_handoff():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.live_url("brw_1")
            await dn.browsers.live_url("brw_1", mode="control", ttl_seconds=600)
            await dn.browsers.revoke_live_url("brw_1", "lvl_1")
            await dn.browsers.handoff.start("brw_1", instructions="Solve the CAPTCHA", timeout_seconds=300, block="all", mode="drive")
            await dn.browsers.handoff.get("brw_1")
            await dn.browsers.handoff.complete("brw_1", result="failed", note="no code")
    asyncio.run(go())
    assert seen == EXPECTED


def test_live_link_limited_to_origins_sync_and_async():
    seen = []
    want = [
        ("POST", "/v1/browsers/brw_1/live-url", {"mode": "drive", "allowed_origins": ["https://www.linkedin.com"], "allow_subdomains": True}),
        ("POST", "/v1/browsers/brw_1/live-url", {"mode": "control", "allowed_origins": ["https://accounts.example.com"]}),
    ]
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.live_url("brw_1", mode="drive", allowed_origins=["https://www.linkedin.com"], allow_subdomains=True)
    dn.browsers.live_url("brw_1", mode="control", allowed_origins=["https://accounts.example.com"])
    assert seen == want
    seen.clear()

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as adn:
            await adn.browsers.live_url("brw_1", mode="drive", allowed_origins=["https://www.linkedin.com"], allow_subdomains=True)
            await adn.browsers.live_url("brw_1", mode="control", allowed_origins=["https://accounts.example.com"])
    asyncio.run(go())
    assert seen == want
