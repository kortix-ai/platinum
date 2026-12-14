"""browsers.credentials, browsers.login and credentials on create, by the sync and async clients:
each call's method, path and body."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.raw_path.decode(), json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"id": "x"})
    return handler


EXPECTED = [
    ("POST", "/v1/browsers/credentials", {"name": "shop", "origins": ["https://shop.example.com"], "username": "u", "password": "p", "totp_secret": "JBSWY3DPEHPK3PXP"}),
    ("GET", "/v1/browsers/credentials?limit=5", None),
    ("GET", "/v1/browsers/credentials/shop", None),
    ("PATCH", "/v1/browsers/credentials/shop", {"password": "p2", "totp_secret": None}),
    ("DELETE", "/v1/browsers/credentials/shop", None),
    ("POST", "/v1/browsers", {"credentials": ["shop"]}),
    ("POST", "/v1/browsers/brw_1/credentials", {"credentials": ["mail"]}),
    ("DELETE", "/v1/browsers/brw_1/credentials/mail", None),
    ("POST", "/v1/browsers/brw_1/login", {"credential": "shop"}),
]


def test_credentials_and_login():
    seen = []
    pt = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    pt.browsers.credentials.create("shop", ["https://shop.example.com"], "u", "p", totp_secret="JBSWY3DPEHPK3PXP")
    pt.browsers.credentials.list(limit=5)
    pt.browsers.credentials.get("shop")
    pt.browsers.credentials.update("shop", password="p2", remove_totp=True)
    pt.browsers.credentials.delete("shop")
    pt.browsers.create(credentials=["shop"])
    pt.browsers.attach_credentials("brw_1", ["mail"])
    pt.browsers.detach_credential("brw_1", "mail")
    pt.browsers.login("brw_1", "shop")
    assert seen == EXPECTED


def test_async_credentials_and_login():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as pt:
            await pt.browsers.credentials.create("shop", ["https://shop.example.com"], "u", "p", totp_secret="JBSWY3DPEHPK3PXP")
            await pt.browsers.credentials.list(limit=5)
            await pt.browsers.credentials.get("shop")
            await pt.browsers.credentials.update("shop", password="p2", remove_totp=True)
            await pt.browsers.credentials.delete("shop")
            await pt.browsers.create(credentials=["shop"])
            await pt.browsers.attach_credentials("brw_1", ["mail"])
            await pt.browsers.detach_credential("brw_1", "mail")
            await pt.browsers.login("brw_1", "shop")
    asyncio.run(go())
    assert seen == EXPECTED
