"""Browser profile accounts: what profiles create/list/update/find_by_external_id send with external_id, and
browsers.create with exclusive, sync and async."""
import asyncio
import json

import httpx
import pytest

from platinum import Platinum, ValidationError
from platinum.aio import AsyncPlatinum

EXPECTED = [
    ("POST", "/v1/browsers/profiles", "", {"exportable": False, "external_id": "acct_1"}),
    ("POST", "/v1/browsers/profiles", "", {"name": "LinkedIn alice", "metadata": {"workspace": "w1"}, "external_id": "acct_2"}),
    ("POST", "/v1/browsers/profiles", "", {"name": "plain"}),
    ("GET", "/v1/browsers/profiles", "external_id=acct_1", None),
    ("PATCH", "/v1/browsers/profiles/bpf_1", "", {"external_id": "acct_3"}),
    ("PATCH", "/v1/browsers/profiles/bpf_1", "", {"external_id": None}),
    ("PATCH", "/v1/browsers/profiles/bpf_1", "", {"exportable": False}),
    ("GET", "/v1/browsers/profiles", "external_id=acct%3A9&limit=1", None),
    ("GET", "/v1/browsers/profiles", "external_id=nobody&limit=1", None),
]


def _handler(seen):
    def handler(req):
        q = req.url.query.decode()
        seen.append((req.method, req.url.path, q, json.loads(req.content) if req.content else None))
        rows = [{"id": "bpf_9", "external_id": "acct:9"}] if "acct%3A9" in q else []
        return httpx.Response(200, json={"id": "bpf_1", "rows": rows, "total": len(rows), "has_more": False})
    return handler


def test_external_id_calls_send_only_what_they_name():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.profiles.create(external_id="acct_1", exportable=False)
    dn.browsers.profiles.create("LinkedIn alice", metadata={"workspace": "w1"}, external_id="acct_2")
    dn.browsers.profiles.create("plain")
    dn.browsers.profiles.list(external_id="acct_1")
    dn.browsers.profiles.update("bpf_1", external_id="acct_3")
    dn.browsers.profiles.update("bpf_1", clear_external_id=True)
    dn.browsers.profiles.update("bpf_1", exportable=False)
    assert dn.browsers.profiles.find_by_external_id("acct:9") == {"id": "bpf_9", "external_id": "acct:9"}
    assert dn.browsers.profiles.find_by_external_id("nobody") is None
    assert seen == EXPECTED
    with pytest.raises(ValueError):
        dn.browsers.profiles.create()
    with pytest.raises(ValueError):
        dn.browsers.profiles.update("bpf_1", external_id="a", clear_external_id=True)
    with pytest.raises(ValueError):
        dn.browsers.profiles.find_by_external_id("")
    assert len(seen) == len(EXPECTED)


def test_async_external_id_calls():
    seen = []

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            await dn.browsers.profiles.create(external_id="acct_1", exportable=False)
            await dn.browsers.profiles.create("LinkedIn alice", metadata={"workspace": "w1"}, external_id="acct_2")
            await dn.browsers.profiles.create("plain")
            await dn.browsers.profiles.list(external_id="acct_1")
            await dn.browsers.profiles.update("bpf_1", external_id="acct_3")
            await dn.browsers.profiles.update("bpf_1", clear_external_id=True)
            await dn.browsers.profiles.update("bpf_1", exportable=False)
            assert await dn.browsers.profiles.find_by_external_id("acct:9") == {"id": "bpf_9", "external_id": "acct:9"}
            assert await dn.browsers.profiles.find_by_external_id("nobody") is None
            with pytest.raises(ValueError):
                await dn.browsers.profiles.create()

    asyncio.run(go())
    assert seen == EXPECTED


def test_create_sends_exclusive_only_when_given():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.create(profile_id="bpf_1", exclusive=True)
    dn.browsers.create(profile_id="bpf_1")

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as adn:
            await adn.browsers.create(profile_id="bpf_1", exclusive=True)

    asyncio.run(go())
    assert [(m, p, b) for m, p, _, b in seen] == [
        ("POST", "/v1/browsers", {"profile_id": "bpf_1", "exclusive": True}),
        ("POST", "/v1/browsers", {"profile_id": "bpf_1"}),
        ("POST", "/v1/browsers", {"profile_id": "bpf_1", "exclusive": True}),
    ]


def test_profile_usage_is_one_get_sync_and_async():
    seen = []
    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen)))
    dn.browsers.profiles.usage("bpf_1")

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as adn:
            await adn.browsers.profiles.usage("bpf_1")

    asyncio.run(go())
    assert seen == [("GET", "/v1/browsers/profiles/bpf_1/usage", "", None)] * 2
    with pytest.raises(ValidationError):
        dn.browsers.profiles.usage("../x")
    assert len(seen) == 2
