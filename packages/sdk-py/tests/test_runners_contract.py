"""The Python SDK's runner, TTL and OIDC rules against the control plane's
OpenAPI (apps/api/openapi.codegen.json), and the answers it reads shaped as the
server sends them. The SDK checks sizes, images, cache tags, cache counts,
size_gb and ttl_seconds before a create is sent, so each limit must be the
server's. When the registry changes one, this file fails until the SDK follows."""

import asyncio
import json
import pathlib

import httpx
import pytest

import platinum
from platinum import AsyncPlatinum, Platinum

SPEC_PATH = pathlib.Path(__file__).resolve().parents[3] / "apps" / "api" / "openapi.codegen.json"
SPEC = json.loads(SPEC_PATH.read_text())
SCHEMAS = SPEC["components"]["schemas"]


def _body(path, method):
    return SPEC["paths"][path][method]["requestBody"]["content"]["application/json"]["schema"]


def test_runner_limits_are_the_servers():
    spec = SCHEMAS["RunnerSpec"]["properties"]
    assert list(platinum.RUNNER_SIZES) == spec["size"]["enum"]
    assert list(platinum.RUNNER_IMAGES) == spec["image"]["enum"]
    assert platinum.MAX_CACHES_PER_RUNNER == spec["caches"]["maxItems"]
    req = SCHEMAS["RunnerCacheRequest"]["properties"]
    assert platinum.CACHE_TAG_PATTERN.pattern == req["tag"]["pattern"]
    assert platinum.CACHE_SIZE_GB_MAX == req["size_gb"]["maximum"]
    for t in (spec["ttl_seconds"], _body("/v1/sandboxes", "post")["properties"]["ttl_seconds"],
              _body("/v1/sandboxes/{id}", "patch")["properties"]["ttl_seconds"]):
        assert (t["minimum"], t["maximum"]) == (platinum.TTL_MIN_SECONDS, platinum.TTL_MAX_SECONDS)


def test_finish_outcomes_and_exchange_fields_are_the_servers():
    item = SCHEMAS["RunnerFinished"]["properties"]["caches"]["items"]["properties"]
    assert list(platinum.RUNNER_FINISH_OUTCOMES) == item["outcome"]["enum"]
    assert sorted(_body("/v1/auth/oidc/exchange", "post")["properties"]) == ["org_id", "token"]


CREATED = {"id": "sbx_r1", "state": "running", "host_id": "h1", "expires_at": "x",
           "runner": {"size": "2vcpu", "image": "ubuntu-2404", "expires_at": "x", "caches": []}}
DELETE_FAILED = {
    "id": "sbx_r1", "success": True, "deleted": False, "finished_at": "2026-12-04T10:00:00Z",
    "caches": [{"tag": "npm", "path": "/root/.npm", "fork_volume_id": "vol_f", "outcome": "promoting"}],
    "error": "the VM could not be deleted (503 unavailable): x; its ttl still deletes it", "code": "delete_failed",
}


def _client(respond, status=200, cls=Platinum):
    calls = []

    def handler(req):
        calls.append((req.method, req.url.path, json.loads(req.content) if req.content else None, dict(req.headers)))
        return httpx.Response(status, json=respond(req))

    return cls(token="tok", api_url="http://t", transport=httpx.MockTransport(handler), retries=0), calls


@pytest.mark.parametrize("caches, msg", [
    ([{"tag": "node:20", "path": "/c"}], "cache tag"),
    ([{"tag": "npm", "path": "/a"}, {"tag": "npm", "path": "/b"}], "npm is named twice"),
    ([{"tag": f"t{i}", "path": f"/c{i}"} for i in range(9)], "at most 8"),
    ([{"tag": "npm", "path": "/c", "size_gb": 1001}], "size_gb"),
])
def test_create_refuses_what_the_server_would(caches, msg):
    pt, calls = _client(lambda r: CREATED)
    with pytest.raises(ValueError, match=msg):
        pt.runners.create(size="2vcpu", caches=caches)
    assert calls == []
    pt.runners.create(size="2vcpu", caches=[{"tag": "npm", "path": "/c", "size_gb": 1000}])
    assert calls[0][2]["runner"]["caches"] == [{"tag": "npm", "path": "/c", "size_gb": 1000}]


def test_create_sends_idempotency_key_and_reports_a_replay():
    pt, calls = _client(lambda r: {**CREATED, "replayed": True})
    r = pt.runners.create(size="2vcpu", idempotency_key="job-1234-attempt-1")
    assert calls[0][3]["idempotency-key"] == "job-1234-attempt-1"
    assert calls[0][2] == {"runner": {"size": "2vcpu"}}
    assert r.replayed is True
    with pytest.raises(ValueError, match="8-255"):
        pt.runners.create(size="2vcpu", idempotency_key="short")
    plain, _ = _client(lambda r: CREATED)
    assert plain.runners.create(size="2vcpu").replayed is False


def test_idempotency_key_is_checked_as_the_server_reads_it():
    # The API trims the header before its 8-255 check: "abcdefg " is 7 there and its 400.
    pt, calls = _client(lambda r: CREATED)
    for bad in ("abcdefg ", " " * 12):
        with pytest.raises(ValueError, match="8-255"):
            pt.runners.create(size="2vcpu", idempotency_key=bad)
    assert calls == []
    pt.runners.create(size="2vcpu", idempotency_key=" job-1234-attempt-2 ")
    assert calls[0][3]["idempotency-key"] == "job-1234-attempt-2"


def test_finish_whose_delete_failed_returns_the_verdict():
    pt, _ = _client(lambda r: DELETE_FAILED, status=502)
    assert pt.runners.finish("sbx_r1", success=True) == DELETE_FAILED
    gw, _ = _client(lambda r: {"error": "bad gateway"}, status=502)
    with pytest.raises(platinum.PlatinumError):
        gw.runners.finish("sbx_r1", success=True)


def test_oidc_exchange_passes_org_id():
    minted = {"api_key": "pt_live_o2", "key_id": "key_1", "expires_at": "x", "org_id": "org_2",
              "scopes": [], "trust_id": "oit_2"}
    pt, calls = _client(lambda r: minted)
    pt.auth.oidc_exchange("eyJ.a.b", org_id="org_2")
    assert calls[0][2] == {"token": "eyJ.a.b", "org_id": "org_2"}
    with pytest.raises(ValueError, match="org_id"):
        pt.auth.oidc_exchange("eyJ.a.b", org_id=" ")

    seen = []

    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(200, json=minted)

    fresh = Platinum.from_oidc("eyJ.a.b", api_url="http://t", transport=httpx.MockTransport(handler), org_id="org_2")
    assert seen == [{"token": "eyJ.a.b", "org_id": "org_2"}] and fresh.token == "pt_live_o2"


def test_async_twins():
    async def go():
        pt, calls = _client(lambda r: {**CREATED, "replayed": True}, cls=AsyncPlatinum)
        r = await pt.runners.create(size="2vcpu", idempotency_key="job-1234-attempt-1")
        assert r.replayed is True and calls[0][3]["idempotency-key"] == "job-1234-attempt-1"
        await pt.aclose()
        bad, _ = _client(lambda r: DELETE_FAILED, status=502, cls=AsyncPlatinum)
        assert await bad.runners.finish("sbx_r1", success=True) == DELETE_FAILED
        with pytest.raises(ValueError, match="cache tag"):
            await bad.runners.caches.delete("node:20")
        ex, calls = _client(lambda r: {"api_key": "k"}, cls=AsyncPlatinum)
        await ex.auth.oidc_exchange("eyJ", org_id="org_2")
        assert calls[0][2] == {"token": "eyJ", "org_id": "org_2"}
        await bad.aclose()
        await ex.aclose()

    asyncio.run(go())
