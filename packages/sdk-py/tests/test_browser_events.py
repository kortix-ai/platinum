"""browsers.events / browsers.all_events: the routes and the query, by the sync and async clients."""
import asyncio
from datetime import datetime, timezone

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

PAGE = {"rows": [], "has_more": False, "next_cursor": None, "retention_days": 7}


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.path, dict(req.url.params)))
        return httpx.Response(200, json=PAGE)
    return handler


def test_browser_events_routes_and_query():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.events("brw_1") == PAGE
    dn.browsers.events("brw_1", limit=2, cursor="c1", since=datetime(2026, 12, 1, tzinfo=timezone.utc))
    dn.browsers.all_events(since="2026-12-01T00:00:00Z")
    assert seen == [
        ("GET", "/v1/browsers/brw_1/events", {}),
        ("GET", "/v1/browsers/brw_1/events", {"limit": "2", "cursor": "c1", "since": "2026-12-01T00:00:00+00:00"}),
        ("GET", "/v1/browsers/events", {"since": "2026-12-01T00:00:00Z"}),
    ]


def test_async_browser_events_routes():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.events("brw_1", cursor="c2")
            await dn.browsers.all_events(limit=5)
    asyncio.run(go())
    assert seen == [
        ("GET", "/v1/browsers/brw_1/events", {"cursor": "c2"}),
        ("GET", "/v1/browsers/events", {"limit": "5"}),
    ]
