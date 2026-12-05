"""Browser cost guardrails in the Python SDK, offline: ``browsers.limits()`` on both clients, and
``browsers.get()`` returning the API's ``usage`` and ``expires_at`` as they are, and
``browsers.create(max_duration_minutes=..., on_expire=...)`` sending the lifetime cap."""

import asyncio
import json

import httpx

from platinum import AsyncPlatinum, Platinum

LIMITS = {
    "running": 2, "max_running": 4, "available": 2, "default_idle_timeout_minutes": 0,
    "prices": {"residential_gib_usd": 8.0, "egress_gib_usd": 0.04},
}
BROWSER = {
    "id": "brw_1", "status": "running", "max_duration_minutes": 60, "on_expire": "pause",
    "expires_at": "2026-12-03T12:00:00Z",
    "usage": {"estimate": True, "running_seconds": 3600, "egress_bytes": 0, "residential_bytes": 0, "estimated_cost_usd": 0.0864},
}


def handler(seen):
    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(f"{request.method} {request.url.path}")
        if request.url.path == "/v1/browsers/limits":
            return httpx.Response(200, json=LIMITS)
        return httpx.Response(200, json=BROWSER)
    return answer


def test_limits_and_usage_sync():
    seen: list = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler(seen)))
    assert dn.browsers.limits() == LIMITS
    got = dn.browsers.get("brw_1")
    assert got["usage"]["estimated_cost_usd"] == 0.0864
    assert got["expires_at"] == "2026-12-03T12:00:00Z"
    assert seen == ["GET /v1/browsers/limits", "GET /v1/browsers/brw_1"]


def test_limits_async():
    seen: list = []

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler(seen))) as adn:
            return await adn.browsers.limits()

    assert asyncio.run(scenario()) == LIMITS
    assert seen == ["GET /v1/browsers/limits"]


def _creates(seen):
    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(201, json={**BROWSER, "cdp_url": "wss://u/?t=k", "cdp_url_expires_at": "z"})
    return answer


def test_create_sends_max_duration_minutes_and_on_expire_only_when_given():
    seen: list = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_creates(seen)))
    assert dn.browsers.create(max_duration_minutes=60, on_expire="delete")["expires_at"] == "2026-12-03T12:00:00Z"
    dn.browsers.create(max_duration_minutes=5)
    dn.browsers.create()
    assert seen == [{"max_duration_minutes": 60, "on_expire": "delete"}, {"max_duration_minutes": 5}, {}]


def test_async_create_sends_max_duration_minutes_and_on_expire():
    seen: list = []

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_creates(seen))) as adn:
            await adn.browsers.create(max_duration_minutes=60, on_expire="pause")
            await adn.browsers.create()

    asyncio.run(scenario())
    assert seen == [{"max_duration_minutes": 60, "on_expire": "pause"}, {}]
