"""browsers.extensions (upload, list, get, delete) and browsers.create(extensions=...), by the sync
and async clients: the upload goes as the raw body with its options in the query."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum

EXT = {"id": "bex_01KZ00000000000000000000AA", "name": "probe", "chrome_id": "a" * 32}


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.path, req.url.query.decode(), req.headers.get("content-type"), req.content))
        if req.url.path == "/v1/browsers":
            return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "extensions": [EXT]})
        return httpx.Response(201 if req.method == "POST" else 200, json=EXT if req.method != "DELETE" else {"id": EXT["id"], "deleted": True})
    return handler


def test_extensions_sync():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    assert dn.browsers.extensions.upload(b"PK\x05\x06zip", name="probe", allow_permissions=["debugger", "proxy"])["id"] == EXT["id"]
    dn.browsers.extensions.upload(b"zip")
    dn.browsers.extensions.list(limit=5)
    dn.browsers.extensions.get(EXT["id"])
    assert dn.browsers.extensions.delete(EXT["id"]) == {"id": EXT["id"], "deleted": True}
    b = dn.browsers.create(extensions=[EXT["id"]])
    assert b["extensions"] == [EXT]
    assert seen[0][:4] == ("POST", "/v1/browsers/extensions", "name=probe&allow_permissions=debugger%2Cproxy", "application/octet-stream")
    assert seen[0][4] == b"PK\x05\x06zip"
    assert seen[1][2] == ""
    assert [(m, p, q) for m, p, q, _, _ in seen[2:5]] == [
        ("GET", "/v1/browsers/extensions", "limit=5"),
        ("GET", f"/v1/browsers/extensions/{EXT['id']}", ""),
        ("DELETE", f"/v1/browsers/extensions/{EXT['id']}", ""),
    ]
    assert json.loads(seen[5][4]) == {"extensions": [EXT["id"]]}


def test_extensions_async():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.extensions.upload(b"zip", name="probe")
            await dn.browsers.extensions.list()
            await dn.browsers.extensions.get(EXT["id"])
            await dn.browsers.extensions.delete(EXT["id"])
            return await dn.browsers.create(extensions=[EXT["id"]])
    b = asyncio.run(go())
    assert b["extensions"] == [EXT]
    assert [(m, p) for m, p, _, _, _ in seen] == [
        ("POST", "/v1/browsers/extensions"), ("GET", "/v1/browsers/extensions"), ("GET", f"/v1/browsers/extensions/{EXT['id']}"),
        ("DELETE", f"/v1/browsers/extensions/{EXT['id']}"), ("POST", "/v1/browsers"),
    ]
    assert seen[0][4] == b"zip"
    assert json.loads(seen[4][4]) == {"extensions": [EXT["id"]]}
