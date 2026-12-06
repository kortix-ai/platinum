"""browsers.create(captcha=...), browsers.captcha_solve and browsers.captcha: the requests sent."""
import asyncio
import json

import httpx

from platinum import Platinum
from platinum.aio import AsyncPlatinum


def _handler(seen):
    def handler(req):
        seen.append((req.method, req.url.path, req.url.query.decode(), json.loads(req.content) if req.content else None))
        if req.url.path.endswith("/captcha/solve"):
            return httpx.Response(200, json={"captchas": [{"type": "turnstile", "outcome": "solved"}]})
        if req.url.path.endswith("/captcha"):
            return httpx.Response(200, json={"settings": {"solve": "auto"}, "totals": {}, "solves": []})
        return httpx.Response(201, json={"id": "brw_1", "cdp_url": "wss://x", "captcha": {"solve": "auto"}})
    return handler


def test_create_sends_captcha_only_when_given_and_solve_posts():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.create(captcha={"solve": "auto", "max_solves": 5})
    dn.browsers.create()
    assert dn.browsers.captcha_solve("brw_1", type="recaptcha_v3", action="login")["captchas"][0]["outcome"] == "solved"
    dn.browsers.captcha_solve("brw_1")
    dn.browsers.captcha("brw_1", limit=5)
    assert [(m, p, q, b) for m, p, q, b in seen] == [
        ("POST", "/v1/browsers", "", {"captcha": {"solve": "auto", "max_solves": 5}}),
        ("POST", "/v1/browsers", "", {}),
        ("POST", "/v1/browsers/brw_1/captcha/solve", "", {"type": "recaptcha_v3", "action": "login"}),
        ("POST", "/v1/browsers/brw_1/captcha/solve", "", {}),
        ("GET", "/v1/browsers/brw_1/captcha", "limit=5", None),
    ]


def test_async_client_has_the_same_calls():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.create(captcha={"solve": "manual"})
            await dn.browsers.captcha_solve("brw_1")
            await dn.browsers.captcha("brw_1")
    asyncio.run(go())
    assert [(m, p) for m, p, _, _ in seen] == [("POST", "/v1/browsers"), ("POST", "/v1/browsers/brw_1/captcha/solve"), ("GET", "/v1/browsers/brw_1/captcha")]
