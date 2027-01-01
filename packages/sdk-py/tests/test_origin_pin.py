"""Which server-supplied ``api_url`` a sandbox handle may pin itself (and the
bearer) to. Security review 2026-10-22; the twin of sdk-ts
test/origin-pin.test.ts.

The handle used to take ``api_url`` verbatim. Reproduced: a control plane
started without PT_PUBLIC_API_URL advertises ``https://api.platinum.dev``
(apps/api/src/regions.ts apiOriginForRegion), so a client configured for
``http://localhost:3000`` sent its token, and every per-sandbox call, to
production. Likewise a cleartext or off-domain ``api_url`` got the token.
Rule: https (http only for loopback or an already-plaintext configuration),
no userinfo, under the configured host's parent domain; a refused origin keeps
the handle on the configured endpoint.
"""
import asyncio

import httpx
import pytest

from platinum import Platinum
from platinum.aio import AsyncPlatinum

TOKEN = "pt_live_pub_secret"


def _handler(api_url, calls):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.url.scheme, request.url.host, request.url.port, request.headers.get("authorization")))
        return httpx.Response(200, json={"id": "sbx_01", "name": None, "state": "running",
                                         "host_id": "h1", "hostId": "h1", "api_url": api_url})
    return handler


def _sync(configured, api_url):
    calls = []
    dn = Platinum(token=TOKEN, api_url=configured, transport=httpx.MockTransport(_handler(api_url, calls)))
    sbx = dn.sandboxes.create(template="t")
    sbx.rename("x")
    return calls, sbx._c.api_url


def _async(configured, api_url):
    calls = []

    async def run():
        async with AsyncPlatinum(token=TOKEN, api_url=configured,
                                 transport=httpx.MockTransport(_handler(api_url, calls))) as dn:
            sbx = await dn.sandboxes.create(template="t")
            await sbx.rename("x")
            return sbx._c.api_url
    return calls, asyncio.run(run())


def _origin(call):
    scheme, host, port, _ = call
    default = {"http": 80, "https": 443}[scheme]
    return f"{scheme}://{host}" + ("" if port in (None, default) else f":{port}")


HOSTILE = [
    # (configured, advertised api_url) — the token must stay on `configured`.
    ("http://localhost:3000", "https://api.platinum.dev"),            # CP without PT_PUBLIC_API_URL
    ("https://api.platinum.dev", "http://us-east.api.platinum.dev"),  # cleartext downgrade
    ("https://api.platinum.dev", "https://api.platinum.dev.evil.example"),
    ("https://api.platinum.dev", "https://u:p@us-east.api.platinum.dev"),
    ("https://api.platinum.dev", "javascript:alert(1)"),
    ("https://api.platinum.dev", 42),
]

DOCUMENTED = [
    ("https://api.platinum.dev", "https://us-east.api.platinum.dev"),
    ("https://us-east.api.platinum.dev", "https://api.platinum.dev"),
    ("https://www.platinum.dev", "https://api.platinum.dev"),
    ("https://api-dev.platinum.dev", "https://us-east.api-dev.platinum.dev"),
    ("http://localhost:3000", "http://127.0.0.1:3001"),
    ("http://cp.internal:8080", "http://us.cp.internal:8080"),
]


@pytest.mark.parametrize("run", [_sync, _async], ids=["sync", "async"])
@pytest.mark.parametrize("configured,advertised", HOSTILE)
def test_hostile_api_url_never_receives_the_token(run, configured, advertised):
    calls, handle_url = run(configured, advertised)
    assert [_origin(c) for c in calls] == [configured, configured]
    assert handle_url == configured


@pytest.mark.parametrize("run", [_sync, _async], ids=["sync", "async"])
@pytest.mark.parametrize("configured,regional", DOCUMENTED)
def test_documented_regional_layouts_still_pin(run, configured, regional):
    calls, handle_url = run(configured, regional + "/")
    assert handle_url == regional
    assert _origin(calls[1]) == regional
    assert calls[1][3] == f"Bearer {TOKEN}"
