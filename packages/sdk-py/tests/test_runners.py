"""Runners as compute, the OIDC exchange and sandbox ttl_seconds — what each
call sends and how the answer is read, on both clients. Offline: every request
goes through httpx.MockTransport."""

import asyncio
import json

import httpx
import pytest

from platinum import AsyncPlatinum, AsyncSandbox, Platinum, Runner, Sandbox

CREATED = {
    "id": "sbx_r1", "state": "running", "host_id": "h1", "expires_at": "2026-12-03T23:00:00Z",
    "runner": {
        "size": "4vcpu", "image": "ubuntu-2404", "expires_at": "2026-12-03T23:00:00Z",
        "caches": [{"tag": "npm", "path": "/root/.npm", "volume_id": "vol_c", "fork_volume_id": "vol_f"}],
    },
}
MINTED = {"api_key": "pt_live_short", "expires_at": "2026-12-03T22:00:00Z", "org_id": "org_1",
          "scopes": ["sandboxes:write"]}


def recorder(respond):
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        calls.append((req.method, req.url.path, body, dict(req.url.params), req.headers.get("authorization")))
        return httpx.Response(200, json=respond(req))

    return calls, handler


def client(respond):
    calls, handler = recorder(respond)
    return Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler), retries=0), calls


def aclient(respond):
    calls, handler = recorder(respond)
    return AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler), retries=0), calls


def test_create_sends_runner_block_and_returns_handle():
    pt, calls = client(lambda r: CREATED)
    r = pt.runners.create(size="4vcpu", caches=[{"tag": "npm", "path": "/root/.npm", "size_gb": 20}],
                          ttl_seconds=1800, name="ci-1", env={"CI": "1"}, ssh_keys=["ssh-ed25519 AAA"],
                          wait_for_running=True)
    method, path, body, params, _ = calls[0]
    assert (method, path) == ("POST", "/v1/sandboxes")
    assert params["wait_for_state"] == "running"
    assert body == {
        "runner": {"size": "4vcpu", "caches": [{"tag": "npm", "path": "/root/.npm", "size_gb": 20}], "ttl_seconds": 1800},
        "name": "ci-1", "env": {"CI": "1"}, "ssh_keys": ["ssh-ed25519 AAA"],
    }
    assert isinstance(r, Runner)
    assert r.id == "sbx_r1" and r.expires_at == "2026-12-03T23:00:00Z"
    assert r.runner["caches"][0]["fork_volume_id"] == "vol_f"
    assert isinstance(r.sandbox, Sandbox) and r.sandbox.id == "sbx_r1"


@pytest.mark.parametrize("kwargs, msg", [
    ({"size": "3vcpu"}, "size must be one of"),
    ({"size": "2vcpu", "image": "debian"}, "image must be one of"),
    ({"size": "2vcpu", "caches": [{"tag": "x", "path": "rel"}]}, "absolute path"),
    ({"size": "2vcpu", "caches": [{"tag": "a", "path": "/c"}, {"tag": "b", "path": "/c"}]}, "mounted twice"),
    ({"size": "2vcpu", "caches": [{"tag": "a", "path": "/c", "size_gb": 0}]}, "size_gb"),
    ({"size": "2vcpu", "ttl_seconds": 59}, "ttl_seconds"),
    ({"size": "2vcpu", "ttl_seconds": 86_401}, "ttl_seconds"),
])
def test_create_refuses_bad_input_before_any_request(kwargs, msg):
    pt, calls = client(lambda r: CREATED)
    with pytest.raises(ValueError, match=msg):
        pt.runners.create(**kwargs)
    assert calls == []


def test_create_without_runner_block_keeps_the_asked_size():
    pt, _ = client(lambda r: {"id": "sbx_2", "state": "provisioning", "host_id": None})
    r = pt.runners.create(size="2vcpu")
    assert r.runner == {"size": "2vcpu", "image": "ubuntu-2404", "expires_at": None, "caches": []}


def test_finish_delete_and_caches():
    row = {"tag": "npm", "size": 1024, "last_used": "2026-12-01T00:00:00Z", "versions": 3}

    def respond(req):
        return {"caches": [row]} if req.url.path == "/v1/runners/caches" else {"success": True, "deleted": True}

    pt, calls = client(respond)
    assert pt.runners.finish("sbx_r1", success=True)["deleted"] is True
    pt.runners.finish("sbx_r1", success=False)
    pt.runners.delete("sbx_r1")
    assert pt.runners.caches.list() == [row]
    pt.runners.caches.delete("node:20")
    assert [(m, p, b) for m, p, b, _, _ in calls] == [
        ("POST", "/v1/sandboxes/sbx_r1/runner/finish", {"success": True}),
        ("POST", "/v1/sandboxes/sbx_r1/runner/finish", {"success": False}),
        ("DELETE", "/v1/sandboxes/sbx_r1", None),
        ("GET", "/v1/runners/caches", None),
        ("DELETE", "/v1/runners/caches/node:20", None),
    ]
    with pytest.raises(ValueError, match="success"):
        pt.runners.finish("sbx_r1", success="yes")  # type: ignore[arg-type]
    for bad in ("a/b", "..", ""):
        with pytest.raises(ValueError):
            pt.runners.caches.delete(bad)


def test_cache_tag_is_percent_encoded_on_the_wire():
    seen = []

    def handler(req):
        seen.append(req.url.raw_path)
        return httpx.Response(200, json={})

    pt = Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))
    pt.runners.caches.delete("node:20 lts")
    assert seen == [b"/v1/runners/caches/node%3A20%20lts"]


def test_caches_list_accepts_a_bare_array():
    pt, _ = client(lambda r: [{"tag": "t", "size_bytes": 5}])
    assert pt.runners.caches.list() == [{"tag": "t", "size_bytes": 5, "size": 5, "last_used": None, "versions": None}]


def test_oidc_exchange_sends_no_client_key():
    pt, calls = client(lambda r: MINTED)
    assert pt.auth.oidc_exchange(" eyJ.a.b ") == MINTED
    method, path, body, _, auth = calls[0]
    assert (method, path, body, auth) == ("POST", "/v1/auth/oidc/exchange", {"token": "eyJ.a.b"}, None)
    with pytest.raises(ValueError, match="OIDC token"):
        pt.auth.oidc_exchange("")


def test_from_oidc_returns_a_client_with_the_minted_key():
    calls, handler = recorder(lambda r: MINTED if r.url.path == "/v1/auth/oidc/exchange" else [])
    pt = Platinum.from_oidc("eyJ.a.b", api_url="http://t", transport=httpx.MockTransport(handler))
    assert pt.token == "pt_live_short"
    pt.runners.caches.list()
    assert calls[0][4] is None
    assert calls[1][4] == "Bearer pt_live_short"


def test_sandbox_ttl_seconds_on_create_and_update():
    pt, calls = client(lambda r: {"id": "sbx_t", "state": "running", "host_id": "h", "expires_at": "x"})
    pt.sandboxes.create(template="pt-base", ttl_seconds=600)
    assert calls[0][2] == {"template": "pt-base", "ttl_seconds": 600}
    with pytest.raises(ValueError, match="ttl_seconds"):
        pt.sandboxes.create(ttl_seconds=10)
    pt.sandboxes.update("sbx_t", ttl_seconds=7200)
    assert calls[1][:3] == ("PATCH", "/v1/sandboxes/sbx_t", {"ttl_seconds": 7200})
    with pytest.raises(ValueError, match="ttl_seconds"):
        pt.sandboxes.update("sbx_t", ttl_seconds=True)  # type: ignore[arg-type]


def test_async_client_mirrors_runners_and_oidc():
    async def go():
        def respond(req):
            if req.url.path == "/v1/auth/oidc/exchange":
                return MINTED
            if req.url.path == "/v1/runners/caches":
                return []
            return CREATED

        pt, calls = aclient(respond)
        r = await pt.runners.create(size="8vcpu", image="ubuntu-2204", ttl_seconds=120)
        assert isinstance(r.sandbox, AsyncSandbox)
        assert r.runner["size"] == "4vcpu"   # what the API answered wins
        await pt.runners.finish(r.id, success=True)
        await pt.runners.delete(r.id)
        assert await pt.runners.caches.list() == []
        await pt.runners.caches.delete("npm")
        assert (await pt.auth.oidc_exchange("eyJ"))["api_key"] == "pt_live_short"
        await pt.sandboxes.create(template="x", ttl_seconds=60)
        await pt.sandboxes.update("sbx_r1", ttl_seconds=60)
        assert [(m, p) for m, p, *_ in calls] == [
            ("POST", "/v1/sandboxes"), ("POST", "/v1/sandboxes/sbx_r1/runner/finish"),
            ("DELETE", "/v1/sandboxes/sbx_r1"), ("GET", "/v1/runners/caches"),
            ("DELETE", "/v1/runners/caches/npm"), ("POST", "/v1/auth/oidc/exchange"),
            ("POST", "/v1/sandboxes"), ("PATCH", "/v1/sandboxes/sbx_r1"),
        ]
        assert calls[0][2] == {"runner": {"size": "8vcpu", "image": "ubuntu-2204", "ttl_seconds": 120}}
        assert calls[5][4] is None
        await pt.aclose()

        calls2, handler = recorder(lambda r: MINTED)
        fresh = await AsyncPlatinum.from_oidc("eyJ", api_url="http://t", transport=httpx.MockTransport(handler))
        assert fresh.token == "pt_live_short"
        await fresh.aclose()

    asyncio.run(go())


def test_caches_list_maps_the_api_fields():
    api = {"tag": "npm", "volume_id": "vol_1", "size_gb": 100, "used_bytes": 2048, "versions": 1,
           "open_copies": 0, "last_used_at": "2026-12-04T03:20:32.481Z", "committed_at": None}
    pt, _ = client(lambda r: [api])
    assert pt.runners.caches.list() == [{**api, "size": 2048, "last_used": "2026-12-04T03:20:32.481Z"}]
