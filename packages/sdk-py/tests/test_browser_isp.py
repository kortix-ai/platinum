"""Static ISP IPs for browsers (POST /v1/browsers proxy {"type": "isp"}), offline: httpx.MockTransport."""
import asyncio
import json

import httpx
import pytest

from platinum import AsyncPlatinum, Platinum, ValidationError


def test_create_sends_an_isp_proxy_and_release_is_delete_isp_ip():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.content))
        if req.method == "DELETE":
            return httpx.Response(200, json={"profile_id": "bpf_1", "released": True, "ip": "203.0.113.9"})
        return httpx.Response(201, json={"id": "brw_1", "proxy": {"type": "isp", "ip": "203.0.113.9"}})

    dn = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))
    b = dn.browsers.create(profile_id="bpf_1", proxy={"type": "isp", "country": "US"})
    assert b["proxy"]["ip"] == "203.0.113.9"
    assert dn.browsers.profiles.release_isp_ip("bpf_1") == {"profile_id": "bpf_1", "released": True, "ip": "203.0.113.9"}
    assert [(m, p) for m, p, _ in seen] == [("POST", "/v1/browsers"), ("DELETE", "/v1/browsers/profiles/bpf_1/isp-ip")]
    assert json.loads(seen[0][2]) == {"profile_id": "bpf_1", "proxy": {"type": "isp", "country": "US"}}
    with pytest.raises(ValidationError):
        dn.browsers.profiles.release_isp_ip("../x")


def test_async_release_isp_ip():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json={"profile_id": "bpf_1", "released": False, "ip": None})

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            return await dn.browsers.profiles.release_isp_ip("bpf_1")

    assert asyncio.run(go()) == {"profile_id": "bpf_1", "released": False, "ip": None}
    assert seen == [("DELETE", "/v1/browsers/profiles/bpf_1/isp-ip")]
