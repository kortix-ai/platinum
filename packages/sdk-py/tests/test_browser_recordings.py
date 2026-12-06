"""Session recordings and the viewport in the Python SDK, offline: ``record`` and ``viewport`` are sent
on a create only when given, and ``browsers.recordings`` lists, gets and deletes on the paths the API
serves, sync and async."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.path, req.url.query.decode(), json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"id": "brw_1", "rows": [], "has_more": False})
    return handler


def test_record_and_recordings_sync():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.create(record=True, viewport={"width": 1280, "height": 720})
    dn.browsers.create()
    dn.browsers.recordings.list("brw_1", limit=5, before="2026-12-04T00:00:00Z")
    dn.browsers.recordings.get("brw_1", "brec_1")
    dn.browsers.recordings.delete("brw_1", "brec_1")
    assert seen[0] == ("POST", "/v1/browsers", "", {"record": True, "viewport": {"width": 1280, "height": 720}})
    assert seen[1] == ("POST", "/v1/browsers", "", {})
    assert seen[2][:2] == ("GET", "/v1/browsers/brw_1/recordings") and "limit=5" in seen[2][2] and "before=" in seen[2][2]
    assert seen[3][:2] == ("GET", "/v1/browsers/brw_1/recordings/brec_1")
    assert seen[4][:2] == ("DELETE", "/v1/browsers/brw_1/recordings/brec_1")


def test_record_and_recordings_async():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.create(record=True, viewport={"width": 1366, "height": 768})
            await dn.browsers.recordings.list("brw_1")
            await dn.browsers.recordings.get("brw_1", "brec_1")
            await dn.browsers.recordings.delete("brw_1", "brec_1")
    asyncio.run(go())
    assert [(m, p) for m, p, _, _ in seen] == [("POST", "/v1/browsers"), ("GET", "/v1/browsers/brw_1/recordings"),
                                              ("GET", "/v1/browsers/brw_1/recordings/brec_1"), ("DELETE", "/v1/browsers/brw_1/recordings/brec_1")]
    assert seen[0][3] == {"record": True, "viewport": {"width": 1366, "height": 768}}
