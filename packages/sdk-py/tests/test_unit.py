"""Offline unit tests — every request goes through httpx.MockTransport, so
``pytest`` passes with no control plane, no network, no credentials.

Run:  pip install -e '.[test]' && pytest
"""

import asyncio
import base64
import inspect
import json
import os

import httpx
import pytest

import platinum
from platinum import (
    AsyncPlatinum,
    AtomicReplaceUnsupportedError,
    AsyncProcess,
    AsyncSandbox,
    AuthenticationError,
    ConflictError,
    ExecResult,
    ForbiddenError,
    NotFoundError,
    Platinum,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    JuicefsManualRecoveryRequiredError,
    Process,
    ProcessEvent,
    ProcessLogs,
    RateLimitError,
    Sandbox,
    ServerError,
    Template,
    ValidationError,
    MAX_EXEC_TIMEOUT_MS,
    # private, but the projections' fallback behavior (only alias, only
    # env_name, neither) is easiest to pin directly rather than through a
    # route that always sends both.
    _to_binding,
    _to_sandbox_secrets,
)


def make_client(handler):
    return Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("resource_id", [
    ".", "..", "../volumes/vol_victim", "%2e%2e", "%252e%252e",
    "a/b", "a\\b", "a?b", "a#b", "a\n", "a\0", "", "a" * 129,
])
def test_sync_resource_ids_reject_before_http(resource_id):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError, match="1-128 characters") as error:
            dn.sandboxes.delete(resource_id)
        assert error.value.code == "invalid_resource_id"
    assert calls == []


def test_dot_only_secret_id_rejects_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError):
            dn.secrets.get("..")
    assert calls == []


def test_sync_unexpose_rejects_non_numeric_port_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        with pytest.raises(ValidationError) as error:
            Sandbox(dn, "sbx_1").unexpose("..")  # type: ignore[arg-type]
        assert error.value.code == "invalid_port"
    assert calls == []


def test_resource_ids_preserve_valid_routes_and_low_level_escape_hatch():
    paths = []

    def handler(request):
        paths.append(request.url.path)
        return httpx.Response(200, json={})

    with make_client(handler) as dn:
        dn.sandboxes.delete("sbx_valid-1")
        dn.request("GET", "/v1/volumes/by-name", query={"name": "x"})
    assert paths == ["/v1/sandboxes/sbx_valid-1", "/v1/volumes/by-name"]


def test_async_resource_id_rejects_before_http():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={})

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            with pytest.raises(ValidationError):
                await dn.volumes.git.delete_project("../volumes/vol_victim")
            with pytest.raises(ValidationError) as error:
                await AsyncSandbox(dn, "sbx_1").unexpose("..")  # type: ignore[arg-type]
            assert error.value.code == "invalid_port"

    run(scenario())
    assert calls == []


# ── constructor ────────────────────────────────────────────────────────────

def test_token_env_fallback(monkeypatch):
    monkeypatch.delenv("PT_TOKEN", raising=False)
    with pytest.raises(ValueError):
        Platinum(api_url="http://t")
    monkeypatch.setenv("PT_TOKEN", "env-tok")
    assert Platinum(api_url="http://t").token == "env-tok"


def test_api_url_trailing_slash():
    assert Platinum(token="t", api_url="http://a//").api_url == "http://a"


def test_share_removed_from_surface():
    """virtio-fs share is disabled — neither client exposes `.share`."""
    assert not hasattr(Sandbox(Platinum(token="t", api_url="http://t"), "sbx_x"), "share")
    assert not hasattr(AsyncSandbox(AsyncPlatinum(token="t", api_url="http://t"), "sbx_x"), "share")


def test_volume_capacity_policy_is_read_not_assumed():
    """A client constant drifts the moment an operator moves the limit."""
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json={
            "capacity": {"default_gib": 5, "max_gib": 64, "unit": "GiB",
                         "default_bytes": 5368709120, "max_bytes": 68719476736},
            "permitted": {"local": True, "shared": True, "juicefs": False},
        })
    dn = make_client(handler)
    policy = dn.volumes.limits()
    assert seen[0] == ("GET", "/v1/volumes/limits")
    assert policy["capacity"]["max_gib"] == 64
    # A GiB is 2**30 bytes, everywhere.
    assert platinum.VOLUME_GIB_BYTES == 1073741824
    assert platinum.volume_gib_to_bytes(5) == 5368709120
    assert policy["capacity"]["default_bytes"] == platinum.volume_gib_to_bytes(5)


def test_async_volume_limits_mirrors_the_sync_client():
    """The two halves must not drift: same route, same shape."""
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json={"capacity": {"default_gib": 5, "max_gib": 5, "unit": "GiB",
                                                      "default_bytes": 5368709120, "max_bytes": 5368709120},
                                         "permitted": {"local": True, "shared": False, "juicefs": False}})
    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t",
                                 transport=httpx.MockTransport(handler)) as dn:
            return await dn.volumes.limits()
    policy = run(go())
    assert seen[0] == ("GET", "/v1/volumes/limits")
    assert policy["capacity"]["unit"] == "GiB"
    assert inspect.signature(AsyncPlatinum(token="t", api_url="http://t").volumes.create).parameters.keys() \
        == inspect.signature(Platinum(token="t", api_url="http://t").volumes.create).parameters.keys()


def test_shared_volume_upload_lengths_are_admitted_without_buffering_iterators():
    seen = []
    def handler(req):
        seen.append((dict(req.headers), req.content))
        return httpx.Response(200, json={"path": "dataset.bin", "size_bytes": 3})

    def chunks():
        yield b"ab"
        yield b"c"

    dn = make_client(handler)
    dn.volumes.upload("vol_1", "dataset.bin", b"abc")
    assert seen[0][0]["content-length"] == "3"
    assert seen[0][1] == b"abc"
    dn.volumes.upload("vol_1", "stream.bin", chunks(), content_length=3)
    assert seen[1][0]["content-length"] == "3"
    assert seen[1][1] == b"abc"
    with pytest.raises(ValueError, match="content_length"):
        dn.volumes.upload("vol_1", "missing.bin", chunks())


def test_async_shared_volume_upload_lengths_are_admitted_without_buffering_iterators():
    seen = []
    async def chunks():
        yield b"ab"
        yield b"c"

    def handler(req):
        seen.append((dict(req.headers), req.content))
        return httpx.Response(200, json={"path": "dataset.bin", "size_bytes": 3})

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            await dn.volumes.upload("vol_1", "stream.bin", chunks(), content_length=3)
            with pytest.raises(ValueError, match="content_length"):
                await dn.volumes.upload("vol_1", "missing.bin", chunks())

    run(scenario())
    assert seen[0][0]["content-length"] == "3"
    assert seen[0][1] == b"abc"


import re as _re

_UUID = _re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def test_volume_size_gib_reads_the_volumes_api_field():
    assert platinum.volume_size_gib({"id": "vol_1", "size_gib": 5}) == 5
    # Older responses carried the same number under these names.
    assert platinum.volume_size_gib({"capacity": {"gib": 20}, "size_gb": 20}) == 20
    assert platinum.volume_size_gib({"size_gb": 20}) == 20


def _vol(name="data", status="ready", **kw):
    return {"id": "vol_1", "name": name, "status": status, "size_gib": 5, "used_bytes": None,
            "created_at": "2026-09-23T00:00:00.000Z", **kw}


def _volumes_server():
    """A fake /v1/volumes that answers every lifecycle call with 202 first,
    so the SDK's waits are exercised, and records each request."""
    seen = []
    polls = {"volume": 0, "mounts": 0, "snapshots": 0, "deleted": False}

    def handler(req):
        body = json.loads(req.content) if req.content and req.headers.get("content-type") == "application/json" else None
        seen.append((req.method, req.url.path, dict(req.url.params), body))
        path, m = req.url.path, req.method
        if path == "/v1/volumes" and m == "POST":
            return httpx.Response(202, json=_vol(status="creating"))
        if path == "/v1/volumes" and m == "GET":
            return httpx.Response(200, json={"volumes": [_vol()]})
        if path in ("/v1/volumes/vol_1", "/v1/volumes/data") and m == "GET":
            if polls["deleted"]:
                return httpx.Response(404, json={"error": "volume not found", "code": "not_found"})
            polls["volume"] += 1
            return httpx.Response(200, json=_vol(status="ready" if polls["volume"] > 1 else "creating"))
        if path == "/v1/volumes/data" and m == "PATCH":
            return httpx.Response(200, json=_vol(name=body.get("name", "data"), size_gib=body.get("size_gib", 5)))
        if path == "/v1/volumes/data" and m == "DELETE":
            polls["deleted"] = True
            return httpx.Response(202, json=_vol(status="deleting"))
        mount = {"volume_id": "vol_1", "sandbox_id": "sbx_1", "mount_path": "/mnt/data", "read_only": True, "sub_path": "a"}
        if path == "/v1/volumes/data/mounts" and m == "POST":
            return httpx.Response(202, json={**mount, "status": "attaching"})
        if path == "/v1/volumes/data/mounts" and m == "GET":
            polls["mounts"] += 1
            if polls["mounts"] == 1:
                return httpx.Response(200, json={"mounts": [{**mount, "status": "attached"}]})
            return httpx.Response(200, json={"mounts": []})
        if path == "/v1/volumes/data/mounts/sbx_1" and m == "DELETE":
            return httpx.Response(202, json={**mount, "status": "detaching"})
        if path == "/v1/volumes/data/files" and m == "GET":
            return httpx.Response(200, json={"entries": [{"path": "a/b.txt", "type": "file", "size": 3, "mtime": "t"}]})
        if path == "/v1/volumes/data/files/content":
            return httpx.Response(206, content=b"bc", headers={"etag": '"e1"'})
        if path in ("/v1/volumes/data/files", "/v1/volumes/data/files/copy"):
            return httpx.Response(204)
        snap = {"id": "vsnap_1", "name": "nightly", "volume_id": "vol_1", "created_at": "t"}
        if path == "/v1/volumes/data/snapshots" and m == "POST":
            return httpx.Response(202, json={**snap, "status": "creating"})
        if path == "/v1/volumes/data/snapshots" and m == "GET":
            polls["snapshots"] += 1
            return httpx.Response(200, json={"snapshots": [{**snap, "status": "ready"}] if polls["snapshots"] == 1 else []})
        if path == "/v1/volumes/data/snapshots/vsnap_1" and m == "DELETE":
            return httpx.Response(202, json={**snap, "status": "deleting"})
        return httpx.Response(418, json={"error": f"unexpected {m} {path}", "code": "internal"})

    return seen, handler


def _volumes_walkthrough(vols):
    """One pass over the whole volumes surface; returns what each call gave back.
    Written once for both clients: ``vols`` is sync or wrapped async."""
    out = {}
    out["create"] = vols.create("data", size_gib=5)
    out["list"] = vols.list()
    out["get"] = vols.get_by_name("data")
    out["rename"] = vols.rename("data", "data2")
    out["resize"] = vols.resize("data", 8)
    out["mount"] = vols.mount("data", "sbx_1", "/mnt/data/", read_only=True, sub_path="a")
    out["unmount"] = vols.unmount("data", "sbx_1")
    out["files"] = vols.list_files("data", "a", recursive=True)
    out["read"] = vols.read_file("data", "a/b.txt", offset=1, length=2, if_match='"e1"')
    out["rm"] = vols.delete_file("data", "a", recursive=True)
    out["cp"] = vols.copy("data", "a/b.txt", "c")
    out["snap"] = vols.create_snapshot("data", name="nightly")
    out["snap_rm"] = vols.delete_snapshot("data", "vsnap_1")
    out["delete"] = vols.delete("data")
    return out


class _Awaiting:
    """Call an async sub-client as if it were sync, one event loop per call."""

    def __init__(self, handler):
        self._handler = handler

    def __getattr__(self, name):
        def call(*a, **kw):
            async def go():
                async with AsyncPlatinum(token="tok", api_url="http://t",
                                         transport=httpx.MockTransport(self._handler)) as dn:
                    return await getattr(dn.volumes, name)(*a, **kw)
            return run(go())
        return call


def test_volumes_api_routes_bodies_and_waits_sync_and_async(monkeypatch):
    monkeypatch.setattr(platinum.time, "sleep", lambda s: None)
    monkeypatch.setattr(asyncio, "sleep", _no_async_sleep)
    seen, handler = _volumes_server()
    out = _volumes_walkthrough(make_client(handler).volumes)

    assert out["create"]["status"] == "ready"  # 202 creating, polled until ready
    assert out["list"][0]["id"] == "vol_1"
    assert out["rename"]["name"] == "data2" and out["resize"]["size_gib"] == 8
    assert out["mount"]["status"] == "attached"
    assert out["unmount"] is None and out["rm"] is None and out["cp"] is None
    assert out["files"][0]["path"] == "a/b.txt"
    assert out["read"] == b"bc"
    assert out["snap"]["status"] == "ready" and out["snap_rm"] is None and out["delete"] is None

    calls = [(m, p) for m, p, _, _ in seen]
    assert calls[:3] == [("POST", "/v1/volumes"), ("GET", "/v1/volumes/vol_1"), ("GET", "/v1/volumes/vol_1")]
    bodies = {(m, p): (q, b) for m, p, q, b in seen}
    assert bodies[("POST", "/v1/volumes")][1] == {"name": "data", "size_gib": 5, "if_exists": "error"}
    assert ("GET", "/v1/volumes/data") in calls  # by name, not /by-name
    assert [b for m, p, _, b in seen if m == "PATCH"] == [{"name": "data2"}, {"size_gib": 8}]
    assert bodies[("POST", "/v1/volumes/data/mounts")][1] == {
        "sandbox_id": "sbx_1", "mount_path": "/mnt/data/", "read_only": True, "sub_path": "a"}
    assert bodies[("GET", "/v1/volumes/data/files")][0] == {"path": "a", "recursive": "true"}
    assert bodies[("DELETE", "/v1/volumes/data/files")] == ({"path": "a", "recursive": "true"}, None)
    assert bodies[("POST", "/v1/volumes/data/files/copy")][1] == {"src_paths": ["a/b.txt"], "dst": "c", "recursive": False}
    assert bodies[("POST", "/v1/volumes/data/snapshots")][1] == {"name": "nightly"}
    assert ("DELETE", "/v1/volumes/data/snapshots/vsnap_1") in calls
    assert calls[-2:] == [("DELETE", "/v1/volumes/data"), ("GET", "/v1/volumes/vol_1")]

    # The async client makes exactly the same requests and returns the same values.
    async_seen, async_handler = _volumes_server()
    assert _volumes_walkthrough(_Awaiting(async_handler)) == out
    assert async_seen == seen


async def _no_async_sleep(_s):
    return None


def test_volume_read_sends_range_and_if_match():
    seen = []
    def handler(req):
        seen.append(dict(req.headers))
        return httpx.Response(200, content=b"x")
    dn = make_client(handler)
    dn.volumes.read_file("data", "f", offset=10, length=5, if_match='"e"')
    dn.volumes.read_file("data", "f", offset=10)
    dn.volumes.download("data", "f")
    assert seen[0]["range"] == "bytes=10-14" and seen[0]["if-match"] == '"e"'
    assert seen[1]["range"] == "bytes=10-"
    assert "range" not in seen[2]


def test_volume_waits_raise_on_failure_and_timeout(monkeypatch):
    monkeypatch.setattr(platinum.time, "sleep", lambda s: None)
    failed = make_client(lambda req: httpx.Response(200, json=_vol(status="failed")))
    with pytest.raises(PlatinumError) as info:
        failed.volumes.get_or_create("data")
    assert info.value.code == "volume_operation_failed"
    creating = make_client(lambda req: httpx.Response(200 if req.method == "GET" else 202, json=_vol(status="creating")))
    with pytest.raises(PlatinumTimeoutError):
        creating.volumes.create("data", timeout=0.01)
    # wait=False hands back the transitional resource without polling.
    assert creating.volumes.create("data", wait=False)["status"] == "creating"


def test_volume_delete_waits_out_a_detaching_mount_sync_and_async(monkeypatch):
    monkeypatch.setattr(platinum.time, "sleep", lambda s: None)
    monkeypatch.setattr(asyncio, "sleep", _no_async_sleep)

    def server():
        state = {"deletes": 0, "listed": 0}
        detaching = {"volume_id": "vol_1", "sandbox_id": "sbx_1", "mount_path": "/mnt/data",
                     "read_only": False, "sub_path": "", "status": "detaching"}

        def handler(req):
            if req.method == "DELETE":
                state["deletes"] += 1
                if state["deletes"] == 1:
                    return httpx.Response(409, json={"error": "volume is mounted", "code": "in_use"})
                return httpx.Response(204)
            if req.url.path.endswith("/mounts"):
                state["listed"] += 1
                return httpx.Response(200, json={"mounts": [detaching] if state["listed"] < 3 else []})
            return httpx.Response(404, json={"error": "volume not found", "code": "not_found"})
        return state, handler

    state, handler = server()
    assert make_client(handler).volumes.delete("data") is None
    assert state["deletes"] == 2

    async def run_async():
        async_state, async_handler = server()
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(async_handler)) as adn:
            assert await adn.volumes.delete("data") is None
        return async_state
    assert asyncio.run(run_async())["deletes"] == 2

    # A mount that is still attached is a real refusal, raised as before.
    attached = make_client(lambda req: httpx.Response(409, json={"error": "volume is mounted", "code": "in_use"})
                           if req.method == "DELETE" else httpx.Response(200, json={"mounts": [{"status": "attached"}]}))
    with pytest.raises(ConflictError):
        attached.volumes.delete("data")


def test_get_or_create_is_one_request_with_if_exists_return():
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json=_vol())
    assert make_client(handler).volumes.get_or_create("data", size_gib=4)["id"] == "vol_1"
    assert seen == [("POST", "/v1/volumes", {"name": "data", "size_gib": 4, "if_exists": "return"})]


def test_volume_refs_accept_names_and_reject_traversal_before_http():
    calls = []
    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(200, json=_vol())
    dn = make_client(handler)
    dn.volumes.get("my.data-v2_1")
    for bad in ("..", ".", "a/b", "a%2f", ""):
        with pytest.raises(ValidationError):
            dn.volumes.get(bad)
    assert calls == ["/v1/volumes/my.data-v2_1"]


def test_older_id_only_routes_resolve_a_volume_name_first_sync_and_async():
    calls = []
    def handler(req):
        calls.append(req.url.path)
        if req.url.path == "/v1/volumes/my.data":
            return httpx.Response(200, json=_vol())
        return httpx.Response(200, json={"path": "a", "size_bytes": 1})
    make_client(handler).volumes.stat("my.data", "a")

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            await adn.volumes.stat("my.data", "a")
    run(scenario())
    stat = f"/v1/volumes/{_vol()['id']}/files/stat"
    assert calls == ["/v1/volumes/my.data", stat, "/v1/volumes/my.data", stat]


def test_sandbox_volumes_use_the_mount_shape_sync_and_async():
    seen = []
    def handler(req):
        seen.append((req.url.path, json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
    mounts = [{"volume": "data", "mount_path": "/mnt/data", "read_only": True, "sub_path": "alice"},
              {"volume": "vol_2", "mount_path": "/mnt/b"}]
    dn = make_client(handler)
    dn.sandboxes.create(template="pt-base", volumes=mounts)
    Sandbox(dn, "sbx_1").fork(volumes="omit")
    Sandbox(dn, "sbx_1").clone("snap_1", volumes="reattach")
    Sandbox(dn, "sbx_1").fork()

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            await adn.sandboxes.create(template="pt-base", volumes=mounts)
            await AsyncSandbox(adn, "sbx_1").fork(volumes="omit")
    run(scenario())

    assert seen[0][1]["volumes"] == mounts and "volume_ids" not in seen[0][1]
    assert seen[1] == ("/v1/sandboxes/sbx_1/fork", {"volumes": "omit"})
    assert seen[2] == ("/v1/sandboxes/sbx_1/clone", {"snapshot_id": "snap_1", "volumes": "reattach"})
    assert seen[3] == ("/v1/sandboxes/sbx_1/fork", {})
    assert seen[4] == seen[0] and seen[5] == seen[1]
    # The earlier spelling is refused, not silently dropped: a lost "mode": "ro"
    # would be a read-write mount.
    with pytest.raises(ValidationError, match="mode"):
        dn.sandboxes.create(template="pt-base", volumes=[{"volume_id": "vol_1", "mount_path": "/m", "mode": "ro"}])
    with pytest.raises(ValidationError):
        Sandbox(dn, "sbx_1").fork(volumes="clone")  # type: ignore[arg-type]
    assert len(seen) == 6


@pytest.mark.parametrize("status,body,headers,cls", [
    (413, {"error": "too many", "code": "quota_exceeded", "limit": 4, "requested": 5}, {}, platinum.QuotaExceededError),
    (503, {"error": "retry shortly", "code": "unavailable"}, {"retry-after": "30"}, ServerError),
    (412, {"error": "the file changed since its ETag was read", "code": "busy"}, {}, ConflictError),
    (416, {"error": "requested range is not satisfiable", "code": "invalid_argument"}, {}, ValidationError),
    (409, {"error": "volume is mounted", "code": "in_use"}, {}, ConflictError),
])
def test_volume_error_envelope_maps_to_sdk_errors(status, body, headers, cls):
    dn = make_client(lambda req: httpx.Response(status, json=body, headers=headers))
    with pytest.raises(cls) as info:
        dn.volumes.read_file("data", "f")
    assert info.value.code == body["code"] and info.value.status == status
    if status == 413:
        assert (info.value.limit, info.value.requested) == (4, 5)
    if status == 503:
        assert info.value.retry_after_seconds == 30


def _uploads_server(fail_part=False):
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path, dict(req.url.params), req.headers.get("x-pt-sha256"), req.content))
        p = req.url.path
        if p == "/v1/volumes/data/uploads":
            return httpx.Response(201, json={"id": "vbu_1", "state": "open", "force": json.loads(req.content)["force"], "expires_at": "t"})
        if p.endswith("/entries"):
            return httpx.Response(200, json={"written": 2, "directories": 0, "bytes": 5})
        if p.endswith("/parts"):
            if fail_part:
                return httpx.Response(400, json={"error": "bad part", "code": "invalid_argument"})
            import hashlib
            return httpx.Response(200, json={"sha256": hashlib.sha256(req.content).hexdigest()})
        if p.endswith("/close"):
            return httpx.Response(200, json={"id": "vbu_1", "state": "closed", "force": True, "expires_at": None, "completed": ["big.bin"]})
        if req.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(418, json={"error": "unexpected", "code": "internal"})
    return seen, handler


def test_upload_files_batches_small_files_and_parts_large_ones(monkeypatch, tmp_path):
    import io
    import tarfile
    monkeypatch.setattr(platinum, "_BATCH_ENTRY_MAX", 8)
    monkeypatch.setattr(platinum, "_BATCH_PART_BYTES", 4)
    big = tmp_path / "big.bin"
    big.write_bytes(b"0123456789")
    files = {"a.txt": b"ab", "/dir/c.txt": b"cde", "big.bin": big}

    seen, handler = _uploads_server()
    done = make_client(handler).volumes.upload_files("data", files, force=True)
    assert done["completed"] == ["big.bin"]
    assert seen[0][:2] == ("POST", "/v1/volumes/data/uploads")
    tar = tarfile.open(fileobj=io.BytesIO(seen[1][4]))
    assert {m.name: tar.extractfile(m).read() for m in tar.getmembers()} == {"a.txt": b"ab", "dir/c.txt": b"cde"}
    parts = sorted((q["n"], q["size"], body) for m, p, q, sha, body in seen if p.endswith("/parts"))
    assert parts == [("0", "10", b"0123"), ("1", "10", b"4567"), ("2", "10", b"89")]
    assert all(sha and len(sha) == 64 for m, p, q, sha, body in seen if p.endswith("/parts"))
    assert seen[-1][1] == "/v1/volumes/data/uploads/vbu_1/close"

    async_seen, async_handler = _uploads_server()
    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(async_handler)) as adn:
            return await adn.volumes.upload_files("data", files, force=True)
    assert run(scenario()) == done
    key = lambda row: (row[0], row[1], sorted(row[2].items()))
    assert sorted(map(key, async_seen)) == sorted(map(key, seen))


def test_upload_files_failure_aborts_and_names_the_session(monkeypatch):
    monkeypatch.setattr(platinum, "_BATCH_ENTRY_MAX", 1)
    seen, handler = _uploads_server(fail_part=True)
    with pytest.raises(ValidationError) as info:
        make_client(handler).volumes.upload_files("data", {"big.bin": b"xyz"})
    assert info.value.upload_id == "vbu_1"
    assert seen[-1][:2] == ("DELETE", "/v1/volumes/data/uploads/vbu_1")


def test_older_volume_routes_still_send_recovery_keys_and_poll_operations():
    seen = []
    polls = 0

    def handler(req):
        nonlocal polls
        seen.append((req.method, req.url.path, req.headers.get("idempotency-key")))
        if req.url.path == "/v1/volume-operations/jop_1":
            polls += 1
            return httpx.Response(200, json={"id": "jop_1", "operation_id": "jop_1", "kind": "usage",
                                             "state": "succeeded" if polls > 1 else "running", "poll_after_ms": 0})
        return httpx.Response(202, json={"id": "jop_1", "operation_id": "jop_1", "kind": "usage", "state": "dispatched"})

    dn = make_client(handler)
    dn.volumes.reconcile_usage("vol_1", idempotency_key="usage-recovery")
    dn.volumes.restore_snapshot("vol_1", "vsnap_1", name="fork", idempotency_key="restore-recovery")
    dn.volumes.restore_snapshot("vol_1", "vsnap_1")
    assert dn.volumes.wait_operation("jop_1", timeout=1)["state"] == "succeeded"

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as adn:
            await adn.volumes.reconcile_usage("vol_1", idempotency_key="usage-recovery")
    run(scenario())
    assert [s[2] for s in seen[:2]] == ["usage-recovery", "restore-recovery"]
    assert seen[1][1] == "/v1/volumes/vol_1/snapshots/vsnap_1/restore"
    assert _UUID.match(seen[2][2])  # minted when the caller passes none
    assert seen[3][1] == "/v1/volume-operations/jop_1" and seen[3][2] is None
    assert seen[-1][2] == "usage-recovery"


def test_failed_older_route_carries_the_minted_key_for_recovery():
    keys = []
    def handler(req):
        keys.append(req.headers.get("idempotency-key"))
        if len(keys) == 1:
            return httpx.Response(503, json={"error": "upstream reset", "code": "unavailable"})
        return httpx.Response(202, json={"id": "jop_1", "state": "dispatched"})
    dn = make_client(handler)
    with pytest.raises(ServerError) as info:
        dn.volumes.reconcile_usage("vol_1")
    assert _UUID.match(info.value.idempotency_key)
    assert len(keys) == 1  # the SDK did not retry on its own
    dn.volumes.reconcile_usage("vol_1", idempotency_key=info.value.idempotency_key)
    assert keys[1] == keys[0]


def test_error_without_a_key_leaves_idempotency_key_unset():
    dn = make_client(lambda req: httpx.Response(404, json={"error": "nope", "code": "not_found"}))
    with pytest.raises(NotFoundError) as info:
        dn.volumes.get("vol_x")
    assert info.value.idempotency_key is None


_RECEIPT = {
    "barrier_id": "vbar_1", "volume_id": "vol_1", "generation": 1, "state": "settled",
    "covers": {}, "attachments_at_barrier": [], "reason": None,
    "created_at": "2026-09-19T00:00:00.000Z", "settled_at": "2026-09-19T00:00:00.000Z",
}


def test_barrier_without_a_key_mints_and_returns_it_sync():
    keys = []
    def handler(req):
        keys.append(req.headers.get("idempotency-key"))
        return httpx.Response(201, json=_RECEIPT)
    dn = make_client(handler)
    got = dn.volumes.barrier("vol_1")
    assert got["barrier_id"] == "vbar_1"
    assert _UUID.match(got["idempotency_key"]) and got["idempotency_key"] == keys[0]
    # Resending the returned key is how a caller recovers the same receipt.
    dn.volumes.barrier("vol_1", idempotency_key=got["idempotency_key"])
    assert keys[1] == keys[0]
    assert dn.volumes.barrier("vol_1", idempotency_key="keep-this-key-01")["idempotency_key"] == "keep-this-key-01"
    assert keys[2] == "keep-this-key-01"
    with pytest.raises(ValueError):
        dn.volumes.barrier("vol_1", idempotency_key="  ")
    assert len(keys) == 3


def test_barrier_without_a_key_mints_and_returns_it_async():
    keys = []
    def handler(req):
        keys.append(req.headers.get("idempotency-key"))
        if len(keys) == 1:
            raise httpx.ReadTimeout("lost", request=req)
        return httpx.Response(201, json=_RECEIPT)
    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
            try:
                await dn.volumes.barrier("vol_1")
            except platinum.PlatinumTimeoutError as e:
                return e, await dn.volumes.barrier("vol_1", idempotency_key=e.idempotency_key)
    err, got = run(scenario())
    assert _UUID.match(err.idempotency_key)
    assert keys == [err.idempotency_key, err.idempotency_key]
    assert got["idempotency_key"] == err.idempotency_key


def test_juicefs_wait_surfaces_manual_recovery_without_claiming_terminal_completion():
    def handler(req):
        assert req.url.path == "/v1/volume-operations/jop_manual"
        return httpx.Response(200, json={
            "id": "jop_manual", "operation_id": "jop_manual", "kind": "attach",
            "state": "uncertain", "manual_required": True,
            "manual_resolution": "attachment_transport", "poll_after_ms": None,
        })

    with pytest.raises(JuicefsManualRecoveryRequiredError) as raised:
        make_client(handler).volumes.wait_operation("jop_manual", timeout=1)
    assert raised.value.operation["manual_required"] is True
    assert raised.value.code == "juicefs_manual_recovery_required"


def test_juicefs_git_sync_and_async_surface_has_only_public_workspace_contract():
    seen = []
    def handler(req):
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body, req.headers.get("idempotency-key")))
        if req.method == "GET":
            if req.url.path == "/v1/git-projects":
                return httpx.Response(200, json=[{"id": "proj_1", "logical_bytes": 7, "logical_inodes": 2}])
            if req.url.path.endswith("/status"): return httpx.Response(200, json={"status": "clean"})
            if req.url.path.endswith("/checkpoints"): return httpx.Response(200, json=[{"id": "jfgcp_1", "state": "ready"}])
            if req.url.path.endswith("/merges"): return httpx.Response(200, json=[{"id": "jfgm_1", "state": "conflicted"}])
            return httpx.Response(200, json={"id": "jfgw_1", "state": "ready"})
        if req.url.path.endswith("/git/workspaces"):
            return httpx.Response(202, json={"workspace_id": "jfgw_1", "operation": {"id": "op_create", "kind": "git_workspace_create", "state": "dispatched"}})
        if req.url.path.endswith("/usage/reconcile"):
            return httpx.Response(202, json={"project_id": "proj_1", "operation": {"id": "op_usage", "kind": "git_project_usage", "state": "dispatched"}})
        if req.url.path.endswith("/checkpoints"):
            return httpx.Response(202, json={"checkpoint_id": "jfgcp_1", "operation": {"id": "op_checkpoint", "kind": "git_checkpoint", "state": "dispatched"}})
        if req.url.path.endswith("/restore"):
            return httpx.Response(202, json={"checkpoint_id": "jfgcp_1", "operation": {"id": "op_restore", "kind": "git_restore", "state": "dispatched"}})
        if req.method == "DELETE":
            return httpx.Response(202, json={"operation": {"id": "op_delete", "kind": "git_workspace_delete", "state": "dispatched"}})
        return httpx.Response(202, json={"merge_id": "jfgm_1", "operation": {"id": "op_merge", "kind": "git_merge", "state": "dispatched"}})

    dn = make_client(handler)
    assert dn.volumes.git.list_projects()[0]["logical_bytes"] == 7
    usage = dn.volumes.git.reconcile_project_usage("proj_1", idempotency_key="git-usage")
    assert usage["project_id"] == "proj_1"
    assert usage["operation"]["kind"] == "git_project_usage"
    assert dn.volumes.git.create_workspace("vol_j", "proj_1", "sbx_1", branch="feature", mount_path="/mnt/git", idempotency_key="git-create")["workspace_id"] == "jfgw_1"
    dn.volumes.git.get_workspace("jfgw_1"); assert dn.volumes.git.status("jfgw_1") == {"status": "clean"}; dn.volumes.git.diff("jfgw_1"); dn.volumes.git.log("jfgw_1"); dn.volumes.git.branches("jfgw_1")
    unavailable = make_client(lambda req: httpx.Response(503, json={"error": "Git workspace read did not complete within the bounded host wait", "code": "git_read_unavailable"}))
    with pytest.raises(ServerError) as unavailable_error:
        unavailable.volumes.git.status("jfgw_1")
    assert unavailable_error.value.code == "git_read_unavailable"
    dn.volumes.git.list_checkpoints("jfgw_1"); dn.volumes.git.checkpoint("jfgw_1", message="checkpoint", idempotency_key="git-checkpoint")
    dn.volumes.git.restore("jfgw_1", "jfgcp_1", idempotency_key="git-restore"); dn.volumes.git.delete_workspace("jfgw_1", retention_days=0, idempotency_key="git-delete")
    dn.volumes.git.project_workspaces("proj_1"); dn.volumes.git.project_merges("proj_1"); dn.volumes.git.merge("proj_1", "feature", "main", idempotency_key="git-merge")

    async def scenario():
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as async_dn:
            assert (await async_dn.volumes.git.list_projects())[0]["id"] == "proj_1"
            await async_dn.volumes.git.reconcile_project_usage("proj_1", idempotency_key="async-git-usage")
            await async_dn.volumes.git.create_workspace("vol_j", "proj_1", "sbx_1", idempotency_key="async-git-create")
            await async_dn.volumes.git.status("jfgw_1")
            await async_dn.volumes.git.checkpoint("jfgw_1", idempotency_key="async-git-checkpoint")
            await async_dn.volumes.git.restore("jfgw_1", "jfgcp_1", idempotency_key="async-git-restore")
            await async_dn.volumes.git.delete_workspace("jfgw_1", idempotency_key="async-git-delete")
            await async_dn.volumes.git.merge("proj_1", "feature", "main", idempotency_key="async-git-merge")
    run(scenario())
    keys = [row[3] for row in seen if row[3]]
    assert keys == ["git-usage", "git-create", "git-checkpoint", "git-restore", "git-delete", "git-merge", "async-git-usage", "async-git-create", "async-git-checkpoint", "async-git-restore", "async-git-delete", "async-git-merge"]
    assert "remote" not in json.dumps(seen)
    assert "gitdir" not in json.dumps(seen)


# ── error mapping ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("status,code,cls", [
    (400, "bad_request", ValidationError),
    (401, "unauthorized", AuthenticationError),
    (403, "scope_forbidden", ForbiddenError),
    (404, "sandbox_not_found", NotFoundError),
    (409, "sandbox_not_running", ConflictError),
    (429, "rate_limited", RateLimitError),
    (500, "internal", ServerError),
])
def test_error_mapping(status, code, cls):
    dn = make_client(lambda req: httpx.Response(status, json={"error": "detail-here", "code": code}))
    with pytest.raises(cls) as ei:
        dn.sandboxes.get("sbx_x")
    assert isinstance(ei.value, PlatinumError)
    assert ei.value.code == code
    # message is actionable from a bare log line: carries code AND detail
    assert code in str(ei.value)
    assert "detail-here" in str(ei.value)


def test_retry_after_seconds():
    dn = make_client(lambda req: httpx.Response(
        429, json={"error": "slow", "code": "rate_limited"}, headers={"retry-after": "17"}))
    with pytest.raises(RateLimitError) as ei:
        dn.me()
    assert ei.value.retry_after_seconds == 17


def test_transport_errors_wrapped():
    def boom(req):
        raise httpx.ConnectError("refused")
    dn = make_client(boom)
    with pytest.raises(PlatinumConnectionError):
        dn.me()

    def slow(req):
        raise httpx.ReadTimeout("too slow")
    dn2 = make_client(slow)
    with pytest.raises(PlatinumTimeoutError):
        dn2.me()


def test_redirects_followed():
    def handler(req):
        if req.url.path == "/v1/orgs":
            return httpx.Response(308, headers={"location": "http://t/v1/orgs/"})
        return httpx.Response(200, json={"rows": []})
    dn = make_client(handler)
    assert dn.request("GET", "/v1/orgs") == {"rows": []}


# ── exec / run_code ────────────────────────────────────────────────────────

def test_exec_normalizes_missing_fields():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"ok": True, "exit_code": 0}}))
    r = Sandbox(dn, "sbx_1").exec("true")
    assert r.stdout == "" and r.stderr == "" and r.exit_code == 0
    assert r.check() is r


def test_exec_check_raises_with_stderr():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"stderr": "ka-boom", "exit_code": 3}}))
    r = Sandbox(dn, "sbx_1").exec(["false"])
    with pytest.raises(PlatinumError) as ei:
        r.check()
    assert ei.value.code == "exec_nonzero_exit"
    assert "ka-boom" in str(ei.value)


def test_exec_accepts_string_command():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"result": {"exit_code": 0}})
    dn = make_client(handler)
    Sandbox(dn, "sbx_1").exec("echo hi && ls")
    assert bodies[0]["cmd"] == "echo hi && ls"


def test_run_code_lang_omitted_unless_set():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"stdout": "42", "exit_code": 0, "duration_ms": 7, "lang": "python"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    r = sbx.run_code("print(42)")
    assert "lang" not in bodies[0]
    assert r.duration_ms == 7 and r.lang == "python"
    sbx.run_code("console.log(1)", lang="node")
    assert bodies[1]["lang"] == "node"


# A hosted exec is cut by the edge long before the API's own ceiling: measured
# against the hosted API, ``sleep 30`` returned in 30.2s while ``sleep 110``
# failed at 90.2s with an HTML error page and no error code. The SDK does NOT
# refuse an over-budget ``timeout_ms``: everything up to ~90s works today, and a
# generous deadline on a command that finishes in seconds must keep working. It
# sends what the caller asked for and reports what the API says actually applied.

def test_exec_budget_is_the_edge_cut_minus_dispatch_headroom():
    assert MAX_EXEC_TIMEOUT_MS == 85_000
    assert MAX_EXEC_TIMEOUT_MS < 90_000   # measured cut


@pytest.mark.parametrize("call", [
    lambda sbx: sbx.exec(["sleep", "110"], timeout_ms=MAX_EXEC_TIMEOUT_MS + 1),
    lambda sbx: sbx.sh("sleep 110", timeout_ms=240_000),
])
def test_over_budget_exec_timeout_is_sent_and_the_clamp_surfaces(call):
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "result": {"exit_code": -1, "error": "timeout"},
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    dn = make_client(handler)
    r = call(Sandbox(dn, "sbx_1"))            # no exception
    assert bodies[0]["timeout_ms"] > MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms_clamped is True
    assert r.exit_code == -1
    assert r.error == "timeout"


def test_run_code_reports_the_clamp_too():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "stdout": "", "exit_code": -1, "lang": "python",
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    r = Sandbox(make_client(handler), "sbx_1").run_code("time.sleep(110)", timeout_ms=300_000)
    assert bodies[0]["timeout_ms"] == 300_000
    assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms_clamped is True


def test_async_over_budget_exec_timeout_is_sent_and_the_clamp_surfaces():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={
            "result": {"exit_code": -1, "error": "timeout"},
            "timeout_ms": MAX_EXEC_TIMEOUT_MS, "timeout_ms_clamped": True,
        })

    async def go():
        async with AsyncPlatinum(token="tok", api_url="http://t",
                                 transport=httpx.MockTransport(handler)) as dn:
            r = await AsyncSandbox(dn, "sbx_1").exec(["sleep", "110"], timeout_ms=240_000)
            assert r.timeout_ms == MAX_EXEC_TIMEOUT_MS
            assert r.timeout_ms_clamped is True
    run(go())
    assert bodies[0]["timeout_ms"] == 240_000


def test_in_budget_exec_is_unchanged_and_reports_no_clamp():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"result": {"stdout": "ok", "exit_code": 0}})

    dn = make_client(handler)
    r = Sandbox(dn, "sbx_1").exec(["sleep", "60"], timeout_ms=MAX_EXEC_TIMEOUT_MS)
    assert r.stdout == "ok"
    assert bodies[0]["timeout_ms"] == MAX_EXEC_TIMEOUT_MS
    assert r.timeout_ms is None
    assert r.timeout_ms_clamped is None
    Sandbox(dn, "sbx_1").exec("true")
    assert bodies[1]["timeout_ms"] == 30_000


# ── waits ──────────────────────────────────────────────────────────────────

def test_wait_running_polls_at_least_once():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "running"}))
    assert Sandbox(dn, "sbx_1").wait_running(timeout=0)["state"] == "running"


def test_wait_state_timeout_and_terminal():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "stopping"}))
    with pytest.raises(PlatinumTimeoutError):
        Sandbox(dn, "sbx_1").wait_state("stopped", timeout=0.05, interval=0.02)

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "failed-start"}))
    with pytest.raises(PlatinumError) as ei:
        Sandbox(dn2, "sbx_1").wait_running(timeout=0.2)
    assert ei.value.code == "terminal_state"


# ── create / list / connect ────────────────────────────────────────────────

def test_create_wait_timeout_ms_implies_wait():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
    dn = make_client(handler)
    dn.sandboxes.create(template="t", wait_timeout_ms=5000)
    assert seen[0] == {"wait_for_state": "running", "wait_timeout_ms": "5000"}
    dn.sandboxes.create(template="t")
    assert seen[1] == {}


def test_create_serializes_template_without_nulls():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})
    dn = make_client(handler)
    dn.sandboxes.create(image=Template.from_alpine_image("3.20").run_cmd("true"))
    img = bodies[0]["image"]
    assert img["base_image"] == "alpine:3.20"
    assert "entrypoint" not in img and "ready_cmd" not in img and "default_cpu" not in img


def test_connect_hydrates_and_404s():
    def handler(req):
        if req.url.path.endswith("sbx_ok"):
            return httpx.Response(200, json={"id": "sbx_ok", "state": "running", "name": "web", "hostId": "h9"})
        return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
    dn = make_client(handler)
    sbx = dn.sandboxes.connect("sbx_ok")
    assert sbx.name == "web" and sbx.host_id == "h9"
    with pytest.raises(NotFoundError):
        dn.sandboxes.connect("sbx_missing")


def test_iter_walks_pages():
    pages = {0: {"rows": [{"id": "a"}, {"id": "b"}], "total": 3, "has_more": True},
             2: {"rows": [{"id": "c"}], "total": 3, "has_more": False}}
    def handler(req):
        return httpx.Response(200, json=pages[int(req.url.params["offset"])])
    dn = make_client(handler)
    assert [s["id"] for s in dn.sandboxes.iter(page_size=2)] == ["a", "b", "c"]


# ── files / networking params ──────────────────────────────────────────────

def test_files_delete_recurse_param():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"ok": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.files.delete("/tmp/dir", recurse=True)
    assert seen[0].get("recurse") == "true"
    sbx.files.delete("/tmp/f")
    assert "recurse" not in seen[1]


def test_files_write_atomic_uses_its_own_route():
    seen = []
    def handler(req):
        seen.append((req.url.path, dict(req.url.params), req.read()))
        return httpx.Response(200, json={"ok": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.files.write("/tmp/f", b"hi")
    sbx.files.write("/tmp/f", b"hi", atomic=False)
    sbx.files.write("/tmp/f", b"hi", atomic=True)
    sbx.files.replace_file("/tmp/f", b"hi")
    # A DIFFERENT path, not a query flag: an old control plane would ignore the
    # flag and answer a plain in-place write with 200.
    assert seen[0][0] == "/v1/sandboxes/sbx_1/files"
    assert seen[1][0] == "/v1/sandboxes/sbx_1/files"
    assert seen[2][0] == "/v1/sandboxes/sbx_1/files/atomic"
    # And neither path grows a new query key.
    assert "atomic" not in seen[0][1]
    assert "atomic" not in seen[2][1]
    # replace_file IS write(atomic=True) — same route, params and body.
    assert seen[3] == seen[2]


def test_files_replace_file_raises_on_a_control_plane_without_the_route():
    # Exactly what a CP that predates atomic replace does: /files answers 200,
    # /files/atomic does not exist at all.
    seen = []
    def handler(req):
        seen.append(req.url.path)
        if req.url.path.endswith("/files/atomic"):
            return httpx.Response(404, json={"error": "no such route", "code": "not_found"})
        return httpx.Response(200, json={"ok": True})
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(AtomicReplaceUnsupportedError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert e.value.status == 404 and e.value.code == "atomic_replace_unsupported"
    with pytest.raises(AtomicReplaceUnsupportedError):
        sbx.files.write("/tmp/f", b"hi", atomic=True)
    # The point of the design: nothing was written in place behind the caller's
    # back, because the request could not be mistaken for a plain one.
    assert all(p.endswith("/files/atomic") for p in seen)
    # The plain write still works against that same old control plane.
    sbx.files.write("/tmp/f", b"hi")
    assert seen[-1] == "/v1/sandboxes/sbx_1/files"


def test_files_atomic_keeps_a_missing_sandbox_a_not_found():
    def handler(req):
        return httpx.Response(404, json={"error": "sandbox not found", "code": "sandbox_not_found"})
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(NotFoundError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert not isinstance(e.value, AtomicReplaceUnsupportedError)


def test_files_replace_file_surfaces_the_old_agent_conflict():
    def handler(req):
        return httpx.Response(409, json={
            "error": "this sandbox's in-VM agent predates atomic replace",
            "code": "atomic_write_unsupported",
            "agent_error": "unknown op: replace_file",
        })
    sbx = Sandbox(make_client(handler), "sbx_1")
    with pytest.raises(ConflictError) as e:
        sbx.files.replace_file("/tmp/f", b"hi")
    assert e.value.code == "atomic_write_unsupported"


def test_async_files_write_atomic_uses_its_own_route():
    async def main():
        seen = []
        def handler(req):
            seen.append((req.url.path, dict(req.url.params), req.read()))
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = AsyncSandbox(dn, "sbx_1")
            await sbx.files.write("/tmp/f", b"hi")
            await sbx.files.write("/tmp/f", b"hi", atomic=True)
            await sbx.files.replace_file("/tmp/f", b"hi")
        assert seen[0][0] == "/v1/sandboxes/sbx_1/files"
        assert seen[1][0] == "/v1/sandboxes/sbx_1/files/atomic"
        assert "atomic" not in seen[1][1]
        assert seen[2] == seen[1]
    run(main())


def test_async_files_replace_file_raises_on_a_control_plane_without_the_route():
    async def main():
        def handler(req):
            if req.url.path.endswith("/files/atomic"):
                return httpx.Response(404, json={"error": "no such route", "code": "not_found"})
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = AsyncSandbox(dn, "sbx_1")
            with pytest.raises(AtomicReplaceUnsupportedError):
                await sbx.files.replace_file("/tmp/f", b"hi")
            # The plain write is unaffected by the missing route.
            await sbx.files.write("/tmp/f", b"hi")
    run(main())


def test_files_exists():
    def handler(req):
        if req.url.params.get("path") == "/there":
            return httpx.Response(200, json={"ok": True, "size": 1, "mode": 420})
        return httpx.Response(404, json={"error": "no such file", "code": "not_found"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    assert sbx.files.exists("/there") is True
    assert sbx.files.exists("/nope") is False


def test_expose_optional_params():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"url": "u", "port": 8080, "sandbox_id": "sbx_1", "public": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.expose(8080, public=True, ttl_seconds=60)
    assert bodies[0] == {"port": 8080, "public": True, "ttl_seconds": 60}
    sbx.expose(8080)
    assert bodies[1] == {"port": 8080}


def test_files_watch_parses_sse():
    sse = (b"event: ready\nid: 1\ndata: ok\n\n"
           b"event: change\nid: 2\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/a.txt\"}\n\n"
           b"event: heartbeat\nid: 3\ndata: ok\n\n")
    dn = make_client(lambda req: httpx.Response(200, content=sse))
    events = list(Sandbox(dn, "sbx_1").files.watch("/w", max_seconds=5))
    assert [e["event"] for e in events] == ["ready", "change", "heartbeat"]
    assert events[1]["data"]["path"] == "/w/a.txt"


# ── Template builder ───────────────────────────────────────────────────────

def test_template_specs_never_emit_none():
    t = Template.from_python_image("3.12-slim").pip_install(["fastapi"])
    for spec in (t.to_spec("x"), t.to_image_spec()):
        assert all(v is not None for v in spec.values()), spec
    with_ep = Template.from_alpine_image("3.20").entrypoint("sleep inf")
    assert with_ep.to_image_spec()["entrypoint"] == "sleep inf"
    assert "ready_cmd" not in with_ep.to_image_spec()


def test_template_container_runtime_emits_kernel_module_capability():
    spec = (Template.from_node_image("22-bookworm")
            .container_runtime()
            .to_spec("ci-worker"))
    assert {"op": "kernel_modules", "profile": "container"} in spec["steps"]


def test_template_dataclass_compat():
    """0.1.0 shipped Template as a dataclass — construction patterns, equality
    and asdict from that release must keep working."""
    import dataclasses
    t1 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])   # positional, 0.1.0-style
    t2 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])
    assert t1 == t2
    assert dataclasses.asdict(t1)["base"] == "alpine:3.20"
    assert Template("a") != Template("b")


def test_template_build_ready_and_timeout():
    polls = {"n": 0}
    def handler(req):
        if req.method == "POST":
            return httpx.Response(200, json={"id": "tpl_9"})
        if req.url.path == "/v1/templates/tpl_9":   # detail row carries the logs
            return httpx.Response(200, json={"id": "tpl_9", "state": "ready", "buildLogs": "step 1/1 done"})
        polls["n"] += 1
        state = "ready" if polls["n"] > 1 else "building"
        return httpx.Response(200, json=[{"id": "tpl_9", "state": state}])
    dn = make_client(handler)
    r = Template.from_alpine_image("3.20").build(dn, "sdk-unit", wait_ms=60_000)
    assert r["state"] == "ready"
    assert r["build_logs"] == "step 1/1 done"

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "tpl_9"})
                      if req.method == "POST" else httpx.Response(200, json=[{"id": "tpl_9", "state": "building"}]))
    with pytest.raises(PlatinumTimeoutError):
        Template.from_alpine_image("3.20").build(dn2, "sdk-unit", wait_ms=1)


# ── async client ───────────────────────────────────────────────────────────

def make_async_client(handler):
    return AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def test_async_basic_flow():
    async def main():
        def handler(req):
            p = req.url.path
            if p == "/v1/sandboxes" and req.method == "POST":
                return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
            if p.endswith("/exec"):
                return httpx.Response(200, json={"result": {"exit_code": 0}})
            if p == "/v1/sandboxes/sbx_404":
                return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = await dn.sandboxes.create(template="t", wait_for_running=True)
            r = await sbx.exec("true")
            assert isinstance(r, ExecResult) and r.stdout == ""
            with pytest.raises(NotFoundError):
                await dn.sandboxes.get("sbx_404")
    run(main())


def test_async_iter_and_watch():
    async def main():
        pages = {0: {"rows": [{"id": "a"}], "total": 2, "has_more": True},
                 1: {"rows": [{"id": "b"}], "total": 2, "has_more": False}}
        sse = (b"event: ready\ndata: ok\n\n"
               b"event: change\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/x\"}\n\n")
        def handler(req):
            if req.url.path == "/v1/sandboxes":
                return httpx.Response(200, json=pages[int(req.url.params["offset"])])
            if req.url.path.endswith("/files/watch"):
                return httpx.Response(200, content=sse)
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            got = [s["id"] async for s in dn.sandboxes.iter(page_size=1)]
            assert got == ["a", "b"]
            from platinum.aio import AsyncSandbox
            sb = AsyncSandbox(dn, "sbx_1")
            events = [e async for e in sb.files.watch("/w", max_seconds=5)]
            assert [e["event"] for e in events] == ["ready", "change"]
    run(main())


def test_children_route_mirrored_sync_and_async():
    """children() shipped on the sync client only; pin the route on both so the
    async twin cannot come back as a differently-shaped stub."""
    seen = []
    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json=[{"id": "sbx_kid"}])

    assert [r["id"] for r in make_client(handler).sandboxes.children("sbx_p")] == ["sbx_kid"]

    async def main():
        async with make_async_client(handler) as dn:
            assert [r["id"] for r in await dn.sandboxes.children("sbx_p")] == ["sbx_kid"]
    run(main())

    assert seen == [("GET", "/v1/sandboxes/sbx_p/children")] * 2


def test_list_parent_filters_mirrored_sync_and_async():
    """The other half of parent/child listing. Both clients must accept
    parent_id/roots_only AND put them on the wire identically — including
    'none', the server's sentinel for "no parent", and roots_only winning over
    a parent_id given alongside it."""
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"rows": [], "total": 0, "has_more": False})

    dn = make_client(handler)
    dn.sandboxes.list(parent_id="sbx_p")
    dn.sandboxes.list(roots_only=True, parent_id="sbx_p")

    async def main():
        async with make_async_client(handler) as adn:
            await adn.sandboxes.list(parent_id="sbx_p")
            await adn.sandboxes.list(roots_only=True, parent_id="sbx_p")
    run(main())

    assert seen[:2] == [{"paginated": "true", "limit": "50", "offset": "0", "parent_id": "sbx_p"},
                        {"paginated": "true", "limit": "50", "offset": "0", "parent_id": "none"}]
    assert seen[2:] == seen[:2]


# ── org secrets ────────────────────────────────────────────────────────────

SECRET = {
    "id": "sec_01J", "name": "stripe", "description": "live key", "current_gen": 3,
    "allow": ["api.stripe.com"], "headers": ["authorization"], "on_echo": "block",
    "created_at": "2026-07-29T00:00:00.000Z", "created_by": "usr_1", "last_used_at": None,
}
BINDING = {
    "id": "sb_01J", "sandbox_id": "sbx_1", "secret_id": "sec_01J", "env_name": "STRIPE",
    "created_at": "2026-07-29T00:00:00.000Z", "revoked_at": None,
}


def test_secrets_create_body_and_projection():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    s = dn.secrets.create("stripe", "sk_live_x", allow=["api.stripe.com"], headers=["authorization"])
    assert seen[0][:2] == ("POST", "/v1/secrets")
    assert seen[0][2] == {"name": "stripe", "value": "sk_live_x",
                          "allow": ["api.stripe.com"], "headers": ["authorization"]}
    assert s["name"] == "stripe" and s["current_gen"] == 3
    # unset optionals are ABSENT, not null
    assert "description" not in seen[0][2] and "on_echo" not in seen[0][2]


@pytest.mark.parametrize("bad", ["*.s3.amazonaws.com", "*", "api.*.com"])
def test_secrets_wildcard_allow_refused_before_the_wire(bad):
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[bad], headers=["x"])
    assert ei.value.code == "wildcard_allow_forbidden"
    # update() guards the same field for the same reason
    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.update("sec_01J", allow=[bad])
    assert ei2.value.code == "wildcard_allow_forbidden"
    assert calls == []


def test_secrets_empty_allow_refused():
    dn = make_client(lambda req: httpx.Response(201, json=SECRET))
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[], headers=["x"])
    assert ei.value.code == "invalid_allow"


def test_secrets_list_normalizes_both_page_shapes():
    wire = make_client(lambda req: httpx.Response(
        200, json={"rows": [SECRET], "next_cursor": "sec_01H", "limit": 50}))
    a = wire.secrets.list(limit=2, cursor="sec_01K")
    assert [x["id"] for x in a["items"]] == ["sec_01J"]
    assert a["cursor"] == "sec_01H"

    contract = make_client(lambda req: httpx.Response(
        200, json={"items": [SECRET], "total": 1, "cursor": None}))
    b = contract.secrets.list()
    assert b["total"] == 1 and b["cursor"] is None


def test_secrets_routes_and_bindings():
    seen = []

    def handler(req):
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body))
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "GET":
            return httpx.Response(200, json={**SECRET, "bindings": [BINDING]})
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "DELETE":
            return httpx.Response(200, json={"id": "sec_01J", "name": "stripe",
                                             "deleted": True, "value_erased": True})
        if req.url.path == "/v1/secrets/bindings":
            return httpx.Response(201, json=BINDING)
        if req.url.path.startswith("/v1/secrets/bindings/"):
            return httpx.Response(200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"})
        return httpx.Response(200, json=SECRET)

    dn = make_client(handler)

    detail = dn.secrets.get("sec_01J")
    assert [b["env_name"] for b in detail["bindings"]] == ["STRIPE"]

    dn.secrets.rotate("sec_01J", "sk_live_new")
    assert seen[1][:2] == ("POST", "/v1/secrets/sec_01J/versions")
    assert seen[1][2] == {"value": "sk_live_new"}

    dn.secrets.update("sec_01J", description="d", headers=["x-api-key"])
    assert seen[2][0] == "PATCH" and seen[2][2] == {"description": "d", "headers": ["x-api-key"]}

    assert dn.secrets.delete("sec_01J")["value_erased"] is True

    b = dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE")
    # BOTH spellings on the wire, always equal, so a control plane that only
    # knows one of them still understands the request.
    assert seen[4][2] == {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}
    assert b["id"] == "sb_01J"

    u = dn.secrets.unbind("sb_01J")
    assert seen[5][0] == "DELETE"
    assert u["revoked_at"] == "2026-07-29T01:00:00.000Z"


def test_secrets_update_sends_name():
    """A rename is reachable through the SDK, sync and async alike."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json={**SECRET, "name": "stripe-live"})

    dn = make_client(handler)
    s = dn.secrets.update("sec_01J", name="stripe-live", description="d")
    assert seen[0][0] == "PATCH"
    assert seen[0][2] == {"name": "stripe-live", "description": "d"}
    assert s["name"] == "stripe-live"

    async def main():
        async with make_async_client(handler) as adn:
            await adn.secrets.update("sec_01J", name="stripe-live", description="d")
    run(main())
    assert seen[1] == seen[0]


WARNING = ("the credential is revoked, but the host did not accept the updated egress policy — "
           "requests from this sandbox to that hostname will fail closed until the policy "
           "is re-applied")


def test_unbind_carries_the_warning_through():
    """The ONLY signal that a revoke left the sandbox's datapath failing closed.
    A projection that drops it turns a broken egress policy into a success."""
    warned = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
    assert warned.secrets.unbind("sb_01J")["warning"] == WARNING

    clean = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"}))
    assert "warning" not in clean.secrets.unbind("sb_01J")

    # An empty string is not a warning.
    blank = make_client(lambda req: httpx.Response(200, json={**BINDING, "warning": ""}))
    assert "warning" not in blank.secrets.unbind("sb_01J")

    # bind() shares the projection and simply never sees the field.
    bound = make_client(lambda req: httpx.Response(201, json=BINDING))
    assert "warning" not in bound.secrets.bind(sandbox_id="sbx_1", secret="a", env_name="A")


def test_async_unbind_carries_the_warning_too():
    """aio reuses _to_binding, so this pins the shared projection, not a copy."""
    async def main():
        handler = (lambda req: httpx.Response(
            200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
        async with make_async_client(handler) as adn:
            assert (await adn.secrets.unbind("sb_01J"))["warning"] == WARNING
    run(main())


def test_secrets_id_is_one_path_segment():
    seen = []

    def handler(req):
        # raw_path, not path: httpx's .path gives the DECODED form, which would
        # hide the very escaping this test exists to pin.
        seen.append(req.url.raw_path.decode())
        return httpx.Response(200, json=SECRET)

    make_client(handler).secrets.get("sec_x/../sandboxes")
    assert seen[0] == "/v1/secrets/sec_x%2F..%2Fsandboxes"


# ── bind(): alias / env_name, one field with two spellings ─────────────────

def test_secrets_bind_alias_and_env_name_equivalence():
    """env_name (positional, the original spelling) and alias (keyword) name
    the same field. Both must reach the wire, always equal, and a positional
    call — the shape that ships today — must still work unchanged."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)
    want = {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}

    dn.secrets.bind("sbx_1", "stripe", "STRIPE")           # positional, pre-alias call shape
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", alias="STRIPE")     # new keyword spelling
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="STRIPE")  # agreeing is fine
    assert seen[-1][2] == want


def test_secrets_bind_alias_conflict_and_required_refused_client_side():
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)

    with pytest.raises(PlatinumError) as ei:
        dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="OTHER")
    assert ei.value.code == "alias_conflict"

    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.bind("sbx_1", "stripe")
    assert ei2.value.code == "alias_required"

    # Both refusals are client-side — neither ever reached the transport.
    assert calls == []


def test_async_secrets_bind_alias_conflict():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content)))
            return httpx.Response(201, json=BINDING)

        async with make_async_client(handler) as adn:
            await adn.secrets.bind("sbx_1", "stripe", "STRIPE")
            assert seen[-1][2] == {"sandbox_id": "sbx_1", "secret": "stripe",
                                   "alias": "STRIPE", "env_name": "STRIPE"}
            with pytest.raises(PlatinumError) as ei:
                await adn.secrets.bind("sbx_1", "stripe", env_name="A", alias="B")
            assert ei.value.code == "alias_conflict"
    run(main())


# ── _to_binding / _to_sandbox_secrets projections ───────────────────────────

def test_to_binding_carries_both_alias_spellings_and_header():
    # only env_name on the wire -> alias falls back to it
    b1 = _to_binding({**BINDING, "header": "authorization"})
    assert b1["alias"] == "STRIPE" and b1["env_name"] == "STRIPE" and b1["header"] == "authorization"

    # only alias on the wire (a control plane that only knows the new spelling)
    b2 = _to_binding({"id": "sb_1", "alias": "OPENAI"})
    assert b2["alias"] == "OPENAI" and b2["env_name"] == "OPENAI"

    # neither -> both empty, never one populated and the other missing
    b3 = _to_binding({"id": "sb_1"})
    assert b3["alias"] == "" and b3["env_name"] == ""
    # no header on the wire -> None, not absent and not ""
    assert b3["header"] is None


SANDBOX_SECRETS_BODY = {
    "sandbox_id": "sbx_1", "epoch": 3, "leased_epoch": 3, "state": "armed",
    "implied_egress": {
        "domains": ["api.stripe.com"],
        "rules": {"api.stripe.com": ["authorization"]},
        "proxy": True,
    },
    "secrets": [{
        "binding_id": "sb_01J", "secret_id": "sec_01J", "secret_name": "stripe",
        "env_name": "STRIPE", "hosts": ["api.stripe.com"], "header": "authorization",
        "on_echo": "block", "gen": 1, "state": "armed",
    }],
}


def test_to_sandbox_secrets_projection():
    out = _to_sandbox_secrets(SANDBOX_SECRETS_BODY)
    assert out["sandbox_id"] == "sbx_1" and out["epoch"] == 3 and out["leased_epoch"] == 3
    assert out["state"] == "armed"
    assert out["implied_egress"] == {
        "domains": ["api.stripe.com"], "rules": {"api.stripe.com": ["authorization"]}, "proxy": True,
    }
    item = out["secrets"][0]
    # alias/env_name fall back to each other exactly like a binding does.
    assert item["alias"] == "STRIPE" and item["env_name"] == "STRIPE"
    assert item["header"] == "authorization" and item["hosts"] == ["api.stripe.com"]
    # policy_blocked/warning are ABSENT, not padded to []/"" — a caller must be
    # able to check `"policy_blocked" in result` rather than a falsy value.
    assert "policy_blocked" not in out and "warning" not in out

    blocked = _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "unavailable",
                                   "policy_blocked": ["proxy_required"], "warning": "w"})
    assert blocked["policy_blocked"] == ["proxy_required"] and blocked["warning"] == "w"
    assert blocked["state"] == "unavailable"

    # an unrecognized state string never leaks through as-is
    assert _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "bogus"})["state"] == "unavailable"

    # garbage input never raises — same defensive-default rule as _to_secret
    assert _to_sandbox_secrets(None)["secrets"] == []
    assert _to_sandbox_secrets(None)["state"] == "unavailable"


# ── sandbox-scoped secrets: sbx.secrets.{list,set,detach} ──────────────────

def test_sandbox_secrets_list_hits_the_right_route():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    got = Sandbox(dn, "sbx_1").secrets.list()
    assert seen[0] == ("GET", "/v1/sandboxes/sbx_1/secrets")
    assert got["sandbox_id"] == "sbx_1" and got["secrets"][0]["alias"] == "STRIPE"


def test_sandbox_secrets_set_serializes_entries_and_hits_put():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.secrets.set(["stripe-live",
                    {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
                    {"secret_id": "sec_02K"}])
    assert seen[0][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
    assert seen[0][2] == {"secrets": [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]}
    # set([]) is a real request that detaches everything, not a no-op skip.
    sbx.secrets.set([])
    assert seen[1][2] == {"secrets": []}


def test_sandbox_secrets_detach_quotes_the_alias():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.raw_path.decode()))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    Sandbox(dn, "sbx_1").secrets.detach("weird/../alias")
    assert seen[0] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/weird%2F..%2Falias")


def test_async_sandbox_secrets_mirror_sync_routes():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

        async with make_async_client(handler) as adn:
            from platinum.aio import AsyncSandbox
            sbx = AsyncSandbox(adn, "sbx_1")
            got = await sbx.secrets.list()
            assert seen[-1][:2] == ("GET", "/v1/sandboxes/sbx_1/secrets")
            assert got["secrets"][0]["env_name"] == "STRIPE"

            await sbx.secrets.set(["stripe-live"])
            assert seen[-1][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
            assert seen[-1][2] == {"secrets": ["stripe-live"]}

            await sbx.secrets.detach("stripe-live")
            assert seen[-1][:2] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/stripe-live")
    run(main())


# ── sandboxes.create(secrets=...) ───────────────────────────────────────────

def test_create_secrets_param_reaches_the_body_serialized():
    """The kwarg whitelist in create() builds `body` key by key — a new kwarg
    not added there is silently dropped. This pins that `secrets=` survives,
    serialized through the same normalizer PUT /:id/secrets uses."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

    dn = make_client(handler)
    dn.sandboxes.create(template="pt-base", secrets=[
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret_id": "sec_02K", "name": "ignored-once-secret_id-is-present"},
    ])
    assert bodies[0]["secrets"] == [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]

    # omitted entirely when not given — never a stray `"secrets": null`.
    dn.sandboxes.create(template="pt-base")
    assert "secrets" not in bodies[1]


def test_async_create_secrets_param_reaches_the_body():
    async def main():
        bodies = []

        def handler(req):
            bodies.append(json.loads(req.content))
            return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

        async with make_async_client(handler) as adn:
            await adn.sandboxes.create(template="pt-base", secrets=["stripe-live"])
            assert bodies[0]["secrets"] == ["stripe-live"]
    run(main())


POISON = {
    "value": "sk_live_LEAKED", "secret_value": "sk_live_LEAKED", "plaintext": "sk_live_LEAKED",
    "placeholder": "pt_secret_0123456789ABCDEFGHJKMNPQRS",
    "value_enc": {"v": 2, "c": "sk_live_LEAKED"},
}


def _poison_handler(req):
    if req.url.path == "/v1/secrets" and req.method == "GET":
        return httpx.Response(200, json={"rows": [{**SECRET, **POISON}], "next_cursor": None})
    if req.url.path.startswith("/v1/secrets/bindings"):
        return httpx.Response(200, json={**BINDING, **POISON})
    if req.url.path.startswith("/v1/sandboxes/") and "/secrets" in req.url.path:
        # GET/PUT/DELETE /:id/secrets — same guarantee, one level down.
        return httpx.Response(200, json={
            **SANDBOX_SECRETS_BODY, **POISON,
            "secrets": [{**SANDBOX_SECRETS_BODY["secrets"][0], **POISON}],
        })
    if req.method == "GET":
        return httpx.Response(200, json={**SECRET, **POISON,
                                         "bindings": [{**BINDING, **POISON}]})
    return httpx.Response(200, json={**SECRET, **POISON})


def _assert_no_value(results):
    for r in results:
        dump = json.dumps(r)
        assert "sk_live_LEAKED" not in dump
        assert "pt_secret_" not in dump
        for k in ("value", "secret_value", "plaintext", "placeholder", "value_enc"):
            assert k not in r


def test_no_sync_method_returns_a_value_even_if_the_api_sends_one():
    """The product guarantee, pinned at the client boundary. Any new secrets
    method must be added here."""
    dn = make_client(_poison_handler)
    _assert_no_value([
        dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
        dn.secrets.list(),
        dn.secrets.get("sec_01J"),
        dn.secrets.update("sec_01J", description="d"),
        dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
        dn.secrets.delete("sec_01J"),
        dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
        dn.secrets.unbind("sb_01J"),
        Sandbox(dn, "sbx_1").secrets.list(),
        Sandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
        Sandbox(dn, "sbx_1").secrets.detach("stripe-live"),
    ])


def test_no_async_method_returns_a_value_either():
    async def main():
        async with make_async_client(_poison_handler) as dn:
            _assert_no_value([
                await dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
                await dn.secrets.list(),
                await dn.secrets.get("sec_01J"),
                await dn.secrets.update("sec_01J", description="d"),
                await dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
                await dn.secrets.delete("sec_01J"),
                await dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
                await dn.secrets.unbind("sb_01J"),
                await AsyncSandbox(dn, "sbx_1").secrets.list(),
                await AsyncSandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
                await AsyncSandbox(dn, "sbx_1").secrets.detach("stripe-live"),
            ])
    run(main())


def test_async_secrets_mirror_the_sync_bodies():
    """Same route, same body, awaited — the mirror rule, checked not assumed."""
    sync_seen, async_seen = [], []

    def rec(sink):
        def handler(req):
            sink.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SECRET)
        return handler

    dn = make_client(rec(sync_seen))
    dn.secrets.create("stripe", "v", allow=["api.stripe.com"], headers=["authorization"],
                      description="d", on_echo="redact")
    dn.secrets.rotate("sec_01J", "v2")

    async def main():
        async with make_async_client(rec(async_seen)) as adn:
            await adn.secrets.create("stripe", "v", allow=["api.stripe.com"],
                                     headers=["authorization"], description="d", on_echo="redact")
            await adn.secrets.rotate("sec_01J", "v2")
    run(main())

    assert sync_seen == async_seen


# ── managed processes ──────────────────────────────────────────────────────

HANDLE = "p_00112233aabbccdd"
PROC_ROUTE = f"/v1/sandboxes/sbx_1/processes/{HANDLE}"

# One registry record, as GET /processes returns it.
RECORD = {"handle": HANDLE, "pid": 142, "cmd": ["python", "-m", "http.server"],
          "started_at": 1754650000, "running": True, "exit_code": 0, "exited_at": 0,
          "pty": False, "timed_out": False, "stdout_len": 4096, "stderr_len": 0}


def sse(*frames):
    """Encode (event, payload) pairs the way the control plane emits them."""
    return b"".join(f"event: {e}\ndata: {json.dumps(p)}\n\n".encode() for e, p in frames)


def proc_client(handler):
    return Sandbox(make_client(handler), "sbx_1").process


def test_process_start_never_sends_a_none():
    """The null-serialization trap: an unset optional must be ABSENT, not null.
    The API validates these with schemas that reject an explicit null, so a
    stray None here 400s a call the caller made correctly."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(201, json={"handle": HANDLE, "pid": 142, "pty": False})

    proc = proc_client(handler)
    proc.start(["sleep", "60"])
    assert bodies[0] == {"cmd": ["sleep", "60"]}

    proc.start("sleep 60", cwd="/workspace", env={"FOO": "bar"}, pty=True,
               cols=120, rows=40, timeout_ms=0)
    assert bodies[1] == {"cmd": "sleep 60", "cwd": "/workspace", "env": {"FOO": "bar"},
                         "pty": True, "cols": 120, "rows": 40, "timeout_ms": 0}
    assert all(None not in b.values() for b in bodies)


def test_process_start_returns_a_live_handle():
    """The create reply carries only handle/pid/pty. A fresh process must still
    read as running (`if not p.running` was true for every process ever started
    before that default), and `cmd` must be the argv the GUEST will run — the
    API wraps a plain string in `sh -c`, so the handle says so too."""
    dn = make_client(lambda req: httpx.Response(
        201, json={"handle": HANDLE, "pid": 142, "pty": True}))
    p = Sandbox(dn, "sbx_1").process.start("echo hi && ls", pty=True)
    assert isinstance(p, Process)
    assert (p.handle, p.pid, p.pty, p.running) == (HANDLE, 142, True, True)
    assert p.cmd == ["sh", "-c", "echo hi && ls"]
    # exit_code is meaningless while running — None, not the guest's placeholder 0.
    assert p.exit_code is None


def test_process_list_and_get_routes_and_exit_code():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        if req.url.path.endswith(HANDLE):
            return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 3,
                                             "exited_at": 1754650009})
        return httpx.Response(200, json={"procs": [RECORD]})

    proc = proc_client(handler)
    procs = proc.list()
    assert [p.handle for p in procs] == [HANDLE]
    assert procs[0].running and procs[0].exit_code is None
    assert procs[0].cmd == ["python", "-m", "http.server"]

    one = proc.get(HANDLE)
    assert (one.running, one.exit_code, one.exited_at) == (False, 3, 1754650009)
    assert seen == [("GET", "/v1/sandboxes/sbx_1/processes"), ("GET", PROC_ROUTE)]


def test_process_logs_offsets_and_binary():
    """Offsets are passed through untouched and base64 comes back as exact
    bytes — the legacy exec path mangles non-UTF-8 into U+FFFD, which is the
    whole reason this encoding exists."""
    seen = []
    raw = b"\xff\xfe\x00binary"

    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={
            "handle": HANDLE, "stdout": base64.b64encode(raw).decode(), "stderr": "",
            "encoding": "base64", "stdout_offset": 4096, "stderr_offset": 0,
            "stdout_dropped": 7, "stderr_dropped": 0, "running": True, "exit_code": 0})

    p = Process(make_client(handler), "sbx_1", RECORD)
    logs = p.logs(stdout_offset=100, stderr_offset=5, limit=1024, encoding="base64")
    assert isinstance(logs, ProcessLogs)
    assert seen[0] == {"stdout_offset": "100", "stderr_offset": "5",
                       "limit": "1024", "encoding": "base64"}
    assert logs.stdout == raw and logs.stderr == b""
    assert logs.stdout_offset == 4096
    # a HOLE, not a statistic: the caller has to be able to see it
    assert logs.stdout_dropped == 7
    assert logs.running and logs.exit_code is None


def test_process_logs_text_is_str_and_limit_is_omitted_when_unset():
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={
            "stdout": "hello\n", "stderr": "warn\n", "encoding": "utf8",
            "stdout_offset": 6, "stderr_offset": 5, "stdout_dropped": 0,
            "stderr_dropped": 0, "running": False, "drained": True,
            "exit_code": 0, "timed_out": True})

    logs = Process(make_client(handler), "sbx_1", RECORD).logs()
    assert "limit" not in seen[0]
    assert logs.stdout == "hello\n" and logs.stderr == "warn\n"
    assert logs.exit_code == 0 and logs.timed_out is True and logs.drained is True


def test_process_stdin_text_vs_bytes_and_close():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"written": 4, "closed": False})

    p = Process(make_client(handler), "sbx_1", RECORD)
    assert p.stdin("yes\n") == 4
    assert bodies[0] == {"data": "yes\n", "encoding": "utf8", "close": False}
    # bytes go base64 — a tarball or a PTY control byte is not valid UTF-8 and
    # the text path would corrupt it
    p.stdin(b"\x03", close=True)
    assert bodies[1] == {"data": base64.b64encode(b"\x03").decode(),
                         "encoding": "base64", "close": True}
    p.close_stdin()
    assert bodies[2] == {"data": "", "encoding": "base64", "close": True}


def test_process_signal_group_is_omitted_unless_asked():
    """group defaults to true IN THE GUEST — sending nothing keeps that single
    source of truth, and signalling only the direct child would leave a shell's
    real work running and reparented to PID 1."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"ok": True, "signal": 15})

    p = Process(make_client(handler), "sbx_1", RECORD)
    p.signal("SIGTERM")
    assert bodies[0] == {"signal": "SIGTERM"}
    p.signal(9, group=False)
    assert bodies[1] == {"signal": 9, "group": False}


def test_process_kill_and_resize_routes():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={"ok": True})

    p = Process(make_client(handler), "sbx_1", RECORD)
    p.resize(120, 40)
    p.kill()
    assert seen == [("POST", f"{PROC_ROUTE}/resize", {"cols": 120, "rows": 40}),
                    ("DELETE", PROC_ROUTE, None)]


def test_process_wait_slices_the_server_side_wait():
    """A single HTTP wait is capped at 55s; a longer budget is spent as
    consecutive waits rather than dying at the 60s edge."""
    waits = []

    def handler(req):
        waits.append(req.url.params["wait_ms"])
        if len(waits) < 2:
            return httpx.Response(200, json={**RECORD, "wait_timed_out": True})
        return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 0,
                                         "wait_timed_out": False})

    p = Process(make_client(handler), "sbx_1", RECORD).wait(timeout_ms=600_000)
    assert waits[0] == "55000"
    assert p.running is False and p.exit_code == 0 and p.wait_timed_out is False


def test_process_wait_timeout_leaves_it_running():
    dn = make_client(lambda req: httpx.Response(200, json={**RECORD, "wait_timed_out": True}))
    p = Process(dn, "sbx_1", RECORD)
    with pytest.raises(PlatinumTimeoutError) as ei:
        p.wait(timeout_ms=0)
    assert ei.value.code == "process_wait_timeout"
    assert "NOT killed" in str(ei.value)
    assert p.running is True


# ── a signal death vs a deliberate exit(143) ───────────────────────────────
#
# The guest reports a signal death as BOTH exit_code 128+N and an explicit
# `signal: N`, and the SDK used to drop the second half — the half that carries
# the answer, because 128+N is ambiguous: a SIGTERMed process and one that
# called exit(143) report the identical code.

SIGTERMED = {**RECORD, "running": False, "exit_code": 143, "signal": 15,
             "exited_at": 1754650009}
CHOSE_143 = {**RECORD, "running": False, "exit_code": 143, "exited_at": 1754650009}


def test_process_record_surfaces_the_signal_that_killed_it():
    p = Process(make_client(lambda req: httpx.Response(200, json=SIGTERMED)),
                "sbx_1", RECORD).refresh()
    assert p.exit_code == 143 and p.exit_signal == 15
    # the repr says "killed", because "exited(143)" is the ambiguous half
    assert "signal 15" in repr(p)


def test_process_normal_exit_carries_no_signal():
    p = Process(make_client(lambda req: httpx.Response(
        200, json={**RECORD, "running": False, "exit_code": 0})), "sbx_1", RECORD).refresh()
    # None, not 0: nothing can be killed by signal 0, so a zero here would make
    # `exit_signal is not None` true for every clean exit there has ever been.
    assert p.exit_code == 0 and p.exit_signal is None


def test_process_exit_143_is_distinguishable_from_a_sigterm():
    killed = Process(make_client(lambda req: httpx.Response(200, json=SIGTERMED)),
                     "sbx_1", RECORD).refresh()
    chose = Process(make_client(lambda req: httpx.Response(200, json=CHOSE_143)),
                    "sbx_1", RECORD).refresh()
    # identical codes — only exit_signal separates the two deaths
    assert killed.exit_code == chose.exit_code == 143
    assert killed.exit_signal == 15 and chose.exit_signal is None


def test_process_refresh_clears_a_stale_signal():
    """A handle that was killed and is then looked at again after a record that
    says otherwise must not keep reporting the kill."""
    records = [SIGTERMED, {**RECORD, "running": False, "exit_code": 0}]
    p = Process(make_client(lambda req: httpx.Response(200, json=records.pop(0))),
                "sbx_1", RECORD)
    assert p.refresh().exit_signal == 15
    assert p.refresh().exit_signal is None


def test_process_logs_carry_the_signal():
    logs = Process(make_client(lambda req: httpx.Response(200, json={
        "stdout": "bye\n", "stderr": "", "encoding": "utf8", "stdout_offset": 4,
        "stderr_offset": 0, "stdout_dropped": 0, "stderr_dropped": 0,
        "running": False, "exit_code": 143, "signal": 15})), "sbx_1", RECORD).logs()
    assert logs.exit_code == 143 and logs.exit_signal == 15


def test_process_stream_exit_event_carries_the_signal():
    def killed(req):
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 143, "signal": 15,
                      "stdout_offset": 0, "stderr_offset": 0})))

    def chose(req):
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 143,
                      "stdout_offset": 0, "stderr_offset": 0})))

    ev = list(Process(make_client(killed), "sbx_1", RECORD).stream())[-1]
    assert (ev.type, ev.exit_code, ev.exit_signal) == ("exit", 143, 15)
    ev2 = list(Process(make_client(chose), "sbx_1", RECORD).stream())[-1]
    assert (ev2.type, ev2.exit_code, ev2.exit_signal) == ("exit", 143, None)


def test_async_process_reports_the_signal_identically():
    """aio is a mirror, not a re-implementation — the record projection and the
    stream decision table are shared, and this is the assertion that says so."""
    async def main():
        def handler(req):
            if req.url.path.endswith("/stream"):
                return httpx.Response(200, content=sse(
                    ("exit", {"type": "exit", "exit_code": 143, "signal": 15,
                              "stdout_offset": 0, "stderr_offset": 0})))
            return httpx.Response(200, json=SIGTERMED)

        async with make_async_client(handler) as adn:
            p = await AsyncProcess(adn, "sbx_1", RECORD).refresh()
            evs = [e async for e in p.stream()]
        return p, evs

    p, evs = run(main())
    assert (p.exit_code, p.exit_signal) == (143, 15)
    assert "signal 15" in repr(p)
    assert (evs[-1].exit_code, evs[-1].exit_signal) == (143, 15)


def test_process_stream_yields_chunks_then_exit():
    body = sse(("stdout", {"type": "stdout", "data": "hi\n", "encoding": "utf8", "offset": 3}),
               ("stderr", {"type": "stderr", "data": "e\n", "encoding": "utf8", "offset": 2}),
               ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 3, "stderr_offset": 2}))
    dn = make_client(lambda req: httpx.Response(200, content=b": keepalive\n\n" + body))
    evs = list(Process(dn, "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["stdout", "stderr", "exit"]
    assert isinstance(evs[0], ProcessEvent) and evs[0].data == "hi\n" and evs[0].offset == 3
    assert evs[2].exit_code == 0
    # the keepalive comment is not an event the caller has to filter out
    assert all(e.type != "message" for e in evs)


def test_process_stream_resumes_from_the_last_offset():
    """A dropped connection must cost nothing: the next request starts at the
    last absolute offset seen, so no byte is replayed and none is lost."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            # output, then the connection ends WITHOUT a terminal event
            return httpx.Response(200, content=sse(
                ("stdout", {"type": "stdout", "data": "part1", "encoding": "utf8", "offset": 5})))
        return httpx.Response(200, content=sse(
            ("stdout", {"type": "stdout", "data": "part2", "encoding": "utf8", "offset": 10}),
            ("exit", {"type": "exit", "exit_code": 0})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(stderr_offset=2))
    assert [e.data for e in evs if e.type == "stdout"] == ["part1", "part2"]
    assert params[0]["stdout_offset"] == "0" and params[0]["stderr_offset"] == "2"
    assert params[1]["stdout_offset"] == "5" and params[1]["stderr_offset"] == "2"


def test_process_stream_surfaces_dropped_bytes():
    body = sse(("stdout", {"type": "stdout", "data": "tail", "encoding": "utf8",
                           "offset": 900, "dropped": 42}),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = list(Process(dn, "sbx_1", RECORD).stream())
    assert evs[0].dropped == 42


def test_process_stream_binary_chunks_are_bytes():
    body = sse(("stdout", {"type": "stdout", "data": base64.b64encode(b"\xff\x00").decode(),
                           "encoding": "base64", "offset": 2}),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = list(Process(dn, "sbx_1", RECORD).stream(encoding="base64"))
    assert evs[0].data == b"\xff\x00"


# ── stream()/logs(): text is decoded HERE, never on the wire ───────────────
#
# "ab😀cd" with the emoji's four bytes cut down the middle. The control plane
# calls Buffer.toString('utf8') on whatever it holds at that instant — one
# ~100ms poll, or one 64 KiB window — so a character straddling that boundary
# used to be decoded in halves and delivered as U+FFFD, with the bytes gone
# before the JSON was written. Nothing downstream could undo it.
SPLIT_WHOLE = "ab😀cd"
SPLIT_A = SPLIT_WHOLE.encode()[:4]   # b'ab\xf0\x9f' — ends mid-character
SPLIT_B = SPLIT_WHOLE.encode()[4:]   # b'\x98\x80cd' — begins mid-character


def out_frame(data: bytes, offset: int, dropped: int = 0):
    """One stdout SSE frame as the API sends it now: base64, absolute offset."""
    return ("stdout", {"type": "stdout", "data": base64.b64encode(data).decode(),
                       "encoding": "base64", "offset": offset, "dropped": dropped})


def cap_frame(stdout_offset: int, stderr_offset: int = 0):
    """The server's per-connection duration cap. NOT the end of the process."""
    return ("end", {"type": "end", "reason": "max_duration",
                    "stdout_offset": stdout_offset, "stderr_offset": stderr_offset})


def test_process_stream_and_logs_always_ask_for_base64():
    """Asking the API for text hands the UTF-8 decode to the layer that cuts the
    buffer, which is the whole defect. The wire is base64 whatever the caller
    asked to be HANDED — the default is still `str`."""
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        if req.url.path.endswith("/stream"):
            return httpx.Response(200, content=sse(("exit", {"type": "exit", "exit_code": 0})))
        return httpx.Response(200, json={
            "stdout": base64.b64encode("héllo".encode()).decode(), "stderr": "",
            "encoding": "base64", "stdout_offset": 6, "stderr_offset": 0,
            "stdout_dropped": 0, "stderr_dropped": 0, "running": False, "exit_code": 0})

    p = Process(make_client(handler), "sbx_1", RECORD)
    logs = p.logs()          # default encoding="utf8"
    list(p.stream())         # default encoding="utf8"
    assert [s["encoding"] for s in seen] == ["base64", "base64"]
    assert logs.stdout == "héllo" and isinstance(logs.stdout, str)
    # `encoding` describes what the CALLER is holding, not what crossed the wire
    assert logs.encoding == "utf8"
    assert p.logs(encoding="base64").stdout == "héllo".encode()


def test_process_stream_reassembles_a_character_split_across_chunks():
    """The defect, and the fix. Chunk one ends mid-emoji: its trailing bytes are
    HELD until chunk two completes them, instead of each half being decoded on
    its own into replacement characters."""
    body = sse(out_frame(SPLIT_A, 4), out_frame(SPLIT_B, 8),
               ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 8, "stderr_offset": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = [e for e in Process(dn, "sbx_1", RECORD).stream() if e.type == "stdout"]
    assert all(isinstance(e.data, str) for e in evs)
    assert "".join(e.data for e in evs) == SPLIT_WHOLE
    # the partial is held, not guessed at: the emoji lands in the chunk that
    # finished it, and the offsets are untouched either way
    assert [e.data for e in evs] == ["ab", "😀cd"]
    assert [e.offset for e in evs] == [4, 8]
    # …and what the old per-chunk decode produced, for contrast — irrecoverably
    old = SPLIT_A.decode("utf-8", "replace") + SPLIT_B.decode("utf-8", "replace")
    assert "�" in old and old != SPLIT_WHOLE


def test_process_stream_carries_the_decoder_across_a_reconnect():
    """A resume asks for exactly the next byte, so a character split over the
    SEAM of a dropped connection reassembles too — the decoder is per stream and
    outlives the connection."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            # ends mid-character AND without a terminal event (a proxy hang-up)
            return httpx.Response(200, content=sse(out_frame(SPLIT_A, 4)))
        return httpx.Response(200, content=sse(
            out_frame(SPLIT_B, 8), ("exit", {"type": "exit", "exit_code": 0})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == SPLIT_WHOLE
    assert params[1]["stdout_offset"] == "4"      # no rewind, no duplicate


def test_process_stream_resets_the_decoder_across_a_hole():
    """`dropped` means the bytes that would have completed the held character
    were evicted. Gluing the far side of a hole onto them would invent a
    character that never existed, so the decoder starts over."""
    body = sse(out_frame(SPLIT_A, 4),
               out_frame("x😀".encode(), 900, dropped=42),
               ("exit", {"type": "exit", "exit_code": 0}))
    dn = make_client(lambda req: httpx.Response(200, content=body))
    evs = [e for e in Process(dn, "sbx_1", RECORD).stream() if e.type == "stdout"]
    assert evs[0].data == "ab"
    assert evs[1].data == "x😀" and evs[1].dropped == 42


# ── stream(): the server's duration cap is a CONNECTION ending ─────────────


def test_process_stream_continues_past_the_servers_duration_cap():
    """The defect: the CP closes every stream at its ~30 min cap with an `end`
    frame, and yielding it and returning truncated any longer tail — silently,
    with no error anywhere and a `running` process still writing. The cap is a
    connection ending, so the loop reopens at the offsets the frame carries."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            return httpx.Response(200, content=sse(out_frame(b"first", 5), cap_frame(5, 2)))
        return httpx.Response(200, content=sse(
            out_frame(b"second", 11),
            ("exit", {"type": "exit", "exit_code": 0, "stdout_offset": 11, "stderr_offset": 2})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(stderr_offset=2))
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == "firstsecond"
    # announced rather than silent — an invisible reconnect makes a hole in a
    # log indistinguishable from a quiet process — and it cost no budget
    assert evs[1].reason == "max_duration" and evs[1].attempt == 0
    assert (evs[1].stdout_offset, evs[1].stderr_offset) == (5, 2)
    # resumed from the `end` frame's own offsets: nothing replayed, nothing lost
    assert params[1]["stdout_offset"] == "5" and params[1]["stderr_offset"] == "2"
    assert evs[-1].exit_code == 0


def test_process_stream_cap_never_spends_the_reconnect_budget():
    """A stream that lives for hours crosses the cap dozens of times. If a
    crossing cost an attempt, the budget would end the tail long before the
    build did — proven here with NO budget at all."""
    seen = []

    def handler(req):
        seen.append(dict(req.url.params))
        if len(seen) <= 3:
            return httpx.Response(200, content=sse(out_frame(b"x", len(seen)),
                                                   cap_frame(len(seen))))
        return httpx.Response(200, content=sse(("exit", {"type": "exit", "exit_code": 7})))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert [e.type for e in evs].count("reconnect") == 3
    assert all(e.attempt == 0 for e in evs if e.type == "reconnect")
    assert evs[-1].type == "exit" and evs[-1].exit_code == 7
    # every reconnect starts at the byte after the last one delivered
    assert [s["stdout_offset"] for s in seen] == ["0", "1", "2", "3"]


def test_process_stream_does_not_spin_on_an_instant_empty_cap():
    """A continuation that costs no budget is only safe because a real cap
    arrives after minutes. An `end` that comes back instantly and empty is
    something upstream closing us, and trusting it would be an unthrottled
    request loop that never gives up — so that one IS charged."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(cap_frame(0)))

    with pytest.raises(PlatinumConnectionError):
        list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert len(calls) == 1


def test_process_stream_exit_ends_the_iterator_at_once():
    """`exit` is the only terminal event: the process is gone and its buffers
    were drained. Nothing after it is read and no connection is reopened."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(
            ("exit", {"type": "exit", "exit_code": 3, "stdout_offset": 9, "stderr_offset": 0}),
            out_frame(b"never", 14)))

    evs = list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert [e.type for e in evs] == ["exit"] and evs[0].exit_code == 3
    assert len(calls) == 1


def test_process_stream_stops_when_the_caller_stops():
    """Breaking out of the loop closes the connection on the way out. An
    abandoned stream is a poll against the guest every 100ms for as long as the
    process lives, and a cap-driven reconnect must not outlive its reader."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(out_frame(b"hi", 2), cap_frame(2)))

    it = Process(make_client(handler), "sbx_1", RECORD).stream()
    assert next(it).type == "stdout"
    it.close()                       # exactly what `break` does to a generator
    assert len(calls) == 1
    with pytest.raises(StopIteration):
        next(it)


def test_async_process_stream_mirrors_the_decoder_and_the_cap():
    """Both fixes, on the async client — which is a separate loop and could
    quietly have kept either defect. The character here is split across the CAP
    seam, so this pins both at once."""
    params = []

    def handler(req):
        params.append(dict(req.url.params))
        if len(params) == 1:
            return httpx.Response(200, content=sse(out_frame(SPLIT_A, 4), cap_frame(4)))
        return httpx.Response(200, content=sse(
            out_frame(SPLIT_B, 8), ("exit", {"type": "exit", "exit_code": 0})))

    async def main():
        async with make_async_client(handler) as dn:
            return [e async for e in AsyncProcess(dn, "sbx_1", RECORD).stream()]

    evs = run(main())
    assert [e.type for e in evs] == ["stdout", "reconnect", "stdout", "exit"]
    assert "".join(e.data for e in evs if e.type == "stdout") == SPLIT_WHOLE
    assert [s["encoding"] for s in params] == ["base64", "base64"]
    assert params[1]["stdout_offset"] == "4"
    assert evs[1].reason == "max_duration" and evs[1].attempt == 0


def test_async_process_stream_stops_when_the_caller_stops():
    """`aclose()` — what `break` inside `async for` does — ends it there."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(out_frame(b"hi", 2), cap_frame(2)))

    async def main():
        async with make_async_client(handler) as dn:
            it = AsyncProcess(dn, "sbx_1", RECORD).stream()
            first = await it.__anext__()
            await it.aclose()
            return first

    assert run(main()).type == "stdout"
    assert len(calls) == 1


def test_process_stream_gives_up_after_the_reconnect_budget():
    """The control plane's `error` frame is a lost-contact report, so it is
    retried like a dropped socket — but not forever."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(200, content=sse(
            ("error", {"type": "error", "error": "lost contact with the in-VM agent"})))

    with pytest.raises(PlatinumConnectionError) as ei:
        list(Process(make_client(handler), "sbx_1", RECORD).stream(max_reconnects=0))
    assert "lost contact" in str(ei.value)
    assert len(calls) == 1


def test_process_stream_does_not_retry_a_4xx():
    """An agent too old for managed processes (409) or a stopped sandbox is a
    verdict, not a blip — retrying it just multiplies the same error."""
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(409, json={"error": "in-VM agent predates managed processes",
                                         "code": "managed_procs_unsupported"})

    with pytest.raises(ConflictError) as ei:
        list(Process(make_client(handler), "sbx_1", RECORD).stream())
    assert ei.value.code == "managed_procs_unsupported"
    assert len(calls) == 1


def test_async_processes_mirror_the_sync_routes_and_bodies():
    """Same routes, same bodies, awaited — checked, not assumed."""
    sync_seen, async_seen = [], []

    def rec(sink):
        def handler(req):
            params = dict(req.url.params)
            # wait() spends its budget as slices of the REMAINING time, so the
            # exact value counts wall-clock microseconds and would differ
            # between the two runs for reasons that have nothing to do with
            # mirroring. Its slicing is pinned by its own test above.
            if "wait_ms" in params:
                params["wait_ms"] = "<remaining>"
            sink.append((req.method, req.url.path, params,
                         json.loads(req.content) if req.content else None))
            if req.url.path.endswith("/stream"):
                return httpx.Response(200, content=sse(
                    ("stdout", {"type": "stdout", "data": "x", "encoding": "utf8", "offset": 1}),
                    ("exit", {"type": "exit", "exit_code": 0})))
            if req.method == "POST" and req.url.path.endswith("/processes"):
                return httpx.Response(201, json={"handle": HANDLE, "pid": 142, "pty": False})
            if req.url.path.endswith("/processes"):
                return httpx.Response(200, json={"procs": [RECORD]})
            if req.url.path.endswith("/logs"):
                return httpx.Response(200, json={
                    "stdout": "o", "stderr": "", "encoding": "utf8", "stdout_offset": 1,
                    "stderr_offset": 0, "stdout_dropped": 0, "stderr_dropped": 0,
                    "running": False, "exit_code": 0})
            if req.url.path.endswith("/stdin"):
                return httpx.Response(200, json={"written": 1, "closed": False})
            return httpx.Response(200, json={**RECORD, "running": False, "exit_code": 0})
        return handler

    def drive_sync():
        sbx = Sandbox(make_client(rec(sync_seen)), "sbx_1")
        p = sbx.process.start(["sleep", "60"], cwd="/workspace", timeout_ms=1000)
        sbx.process.list()
        sbx.process.get(HANDLE)
        p.logs(stdout_offset=1)
        list(p.stream())
        p.stdin("y")
        p.signal("SIGTERM")
        p.resize(80, 24)
        p.refresh()
        p.wait(timeout_ms=1000)
        p.kill()

    async def drive_async():
        async with make_async_client(rec(async_seen)) as adn:
            sbx = AsyncSandbox(adn, "sbx_1")
            p = await sbx.process.start(["sleep", "60"], cwd="/workspace", timeout_ms=1000)
            await sbx.process.list()
            await sbx.process.get(HANDLE)
            await p.logs(stdout_offset=1)
            [e async for e in p.stream()]
            await p.stdin("y")
            await p.signal("SIGTERM")
            await p.resize(80, 24)
            await p.refresh()
            await p.wait(timeout_ms=1000)
            await p.kill()

    drive_sync()
    run(drive_async())
    assert sync_seen == async_seen


def test_async_process_handle_mirrors_the_sync_one():
    """The two Process handles are not reachable from the client without a live
    API, so the reflection gates below never walk them. This is their mirror
    check: same public members, same signatures, and awaitable on the async
    side — a plain `def` twin would break every caller that awaits it."""
    sync_p = Process(Platinum(token="x", api_url="http://127.0.0.1:1"), "sbx_1", RECORD)
    async_p = AsyncProcess(AsyncPlatinum(token="x", api_url="http://127.0.0.1:1"), "sbx_1", RECORD)
    gaps = []
    for name in _public_members(sync_p):
        sync_value = getattr(sync_p, name)
        if not hasattr(async_p, name):
            gaps.append(f"missing: Process.{name}")
            continue
        async_value = getattr(async_p, name)
        if not callable(sync_value):
            continue
        if not (inspect.iscoroutinefunction(async_value) or inspect.isasyncgenfunction(async_value)):
            gaps.append(f"AsyncProcess.{name} cannot be awaited")
            continue
        if inspect.signature(sync_value).parameters != inspect.signature(async_value).parameters:
            gaps.append(f"AsyncProcess.{name} signature differs")
    assert not gaps, gaps
    # generator on one side, async generator on the other — same op, both usable
    assert inspect.isgeneratorfunction(sync_p.stream)
    assert inspect.isasyncgenfunction(async_p.stream)


# Sync members whose async twin is spelled differently. Mapped rather than
# exempted, so the twin still has to exist: httpx names the coroutine teardown
# `aclose()` and the async client follows that convention.
_ASYNC_NAME_OVERRIDES = {"close": "aclose"}

# Sync members with genuinely NO async form, keyed by full dotted path so an
# exemption can never leak to a same-named member on another sub-client. Every
# entry must carry the reason it cannot be mirrored. Empty is the goal —
# anything parked here is a real hole in platinum.aio, not a naming quirk.
_ASYNC_SURFACE_EXEMPT: dict[str, str] = {}

# Same idea one level down: a PARAMETER of a mirrored method that the async
# twin legitimately does not take, or takes with a different default. Keyed
# "dotted.path(param)". Currently empty, and that is the honest state — every
# twin pair takes identical arguments. An async-only knob (a timeout the sync
# call has no use for, say) does NOT belong here: the walk is one-directional
# and never looks at parameters only the async side has.
_ASYNC_PARAM_EXEMPT: dict[str, str] = {}

# Twins that mirror the name AND the signature but are a plain `def` on the
# async client. That still breaks every caller that awaits them, so it is a gap
# by default; the entries here are the members that legitimately issue no
# request and so have nothing to await on either side.
_ASYNC_SYNC_TWIN_OK = {
    "sandbox.exposed_url": "reads the handle's own state — makes no request",
}


def _public_members(obj):
    return [n for n in dir(obj) if not n.startswith("_")]


def _is_sub_client(value):
    """Our own sub-client objects (.sandboxes, .files, .secrets, …) — the thing
    worth recursing into. Bound methods and plain str/list/None attributes are
    leaves, and a sub-client merely resolving on both sides says nothing about
    the methods hanging off it."""
    return not callable(value) and type(value).__module__.split(".")[0] == "platinum"


def _async_surface_gaps(sync_obj, async_obj, path):
    """Public members of ``sync_obj`` that ``async_obj`` does not have, walked
    recursively into sub-clients (.sandboxes, .files, .secrets, …) — that is
    where most of the surface lives and where drift actually happens."""
    gaps = []
    for name in _public_members(sync_obj):
        full = f"{path}.{name}"
        if full in _ASYNC_SURFACE_EXEMPT:
            continue
        twin = _ASYNC_NAME_OVERRIDES.get(name, name)
        if not hasattr(async_obj, twin):
            gaps.append(full)
            continue
        value = getattr(sync_obj, name)
        if _is_sub_client(value):
            gaps += _async_surface_gaps(value, getattr(async_obj, twin), full)
    return gaps


def _async_signature_gaps(sync_obj, async_obj, path):
    """Twin pairs whose async signature does not accept everything the sync one
    does — the same walk, one level deeper than existence.

    Existence is not parity: sandboxes.list mirrored by NAME for a release
    while silently dropping parent_id/roots_only, so
    ``await dn.sandboxes.list(parent_id=p)`` raised TypeError on a call the
    sync client answered. hasattr can never see that.

    One-directional, like the existence walk: a parameter only the ASYNC twin
    takes breaks nothing for code moving sync -> async, so it is not a gap.
    """
    gaps = []
    for name in _public_members(sync_obj):
        full = f"{path}.{name}"
        if full in _ASYNC_SURFACE_EXEMPT:
            continue
        twin = _ASYNC_NAME_OVERRIDES.get(name, name)
        if not hasattr(async_obj, twin):
            continue          # a missing member is _async_surface_gaps' finding
        sync_value, async_value = getattr(sync_obj, name), getattr(async_obj, twin)
        if _is_sub_client(sync_value):
            gaps += _async_signature_gaps(sync_value, async_value, full)
            continue
        if not callable(sync_value):
            continue
        if not callable(async_value):
            gaps.append(f"{full}: callable on the sync client, not on the async one")
            continue
        if (full not in _ASYNC_SYNC_TWIN_OK
                and not inspect.iscoroutinefunction(async_value)
                and not inspect.isasyncgenfunction(async_value)):
            # Identical name, identical signature, still unusable: `await` on a
            # plain def raises at runtime, and neither of the other two gates
            # looks at what the twin actually is.
            gaps.append(f"{full}: async twin is a plain def — cannot be awaited")
            continue
        # Both sides are bound methods here, so `self` is already gone. All four
        # shapes the clients use (def / async def / generator / async generator)
        # report their parameters identically, so one comparison covers them.
        sync_params = inspect.signature(sync_value).parameters
        async_params = inspect.signature(async_value).parameters
        for pname, param in sync_params.items():
            if f"{full}({pname})" in _ASYNC_PARAM_EXEMPT:
                continue
            twin_param = async_params.get(pname)
            if twin_param is None:
                gaps.append(f"{full}({pname}): not accepted by the async twin")
            elif twin_param.default != param.default:
                gaps.append(f"{full}({pname}): default {param.default!r} -> {twin_param.default!r}")
            elif twin_param.kind != param.kind:
                # e.g. positional on one side, keyword-only on the other — the
                # call still type-checks by name and then fails at runtime.
                gaps.append(f"{full}({pname}): {param.kind.name} -> {twin_param.kind.name}")
        # The other direction, but only for parameters that are REQUIRED. An
        # async-only knob with a default is fine (sync code that never passes it
        # keeps working); one without a default makes the translated call raise
        # TypeError, which the sync-side walk above can never see because the
        # parameter does not exist there to iterate.
        for pname, param in async_params.items():
            if pname in sync_params or f"{full}({pname})" in _ASYNC_PARAM_EXEMPT:
                continue
            if param.default is inspect.Parameter.empty and param.kind not in (
                    inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
                gaps.append(f"{full}({pname}): required by the async twin only")
    return gaps


def _twin_roots():
    """The sync/async object pairs both reflection passes walk. Two entry
    points, because a sandbox handle is not reachable from the client without
    a live API — between them they cover every sub-client."""
    import platinum.aio as aio
    sync_dn = Platinum(token="x", api_url="http://127.0.0.1:1")
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    return [(sync_dn, dn, "client"),
            (Sandbox(sync_dn, "sbx_x"), aio.AsyncSandbox(dn, "sbx_x"), "sandbox")]


# Three gates, kept apart because they fail on three different mistakes:
# implemented-but-undeclared (existence), implemented-but-incomplete
# (signatures), and declared-but-unimplemented (the manifest).


def test_async_mirrors_sync_surface():
    """platinum.aio must expose every public member the sync client does.

    Reflected against the real sync client rather than the manifest, because
    that is what catches an op which is implemented but never declared — how
    sandboxes.children stayed invisible to both parity gates for a release.
    """
    gaps = []
    for sync_obj, async_obj, label in _twin_roots():
        gaps += _async_surface_gaps(sync_obj, async_obj, label)
    assert not gaps, f"on the sync client but missing from platinum.aio: {gaps}"


def test_async_twins_accept_the_same_arguments():
    """A mirrored NAME with a narrower signature is still a broken mirror —
    see _async_signature_gaps for the one that shipped."""
    gaps = []
    for sync_obj, async_obj, label in _twin_roots():
        gaps += _async_signature_gaps(sync_obj, async_obj, label)
    assert not gaps, f"async twin narrower than the sync method: {gaps}"


def test_signature_gate_sees_both_directions(monkeypatch):
    """The gate itself, against the two shapes it exists to tell apart.

    A REQUIRED async-only parameter breaks the translated call (`await
    op()` raises TypeError) and the sync-side walk cannot see it, because the
    parameter does not exist there to iterate. An OPTIONAL async-only knob
    breaks nothing and must stay legal, or every timeout argument becomes a
    false positive.
    """
    import platinum.aio as aio

    async def required_extra(self, sandbox_id, *, tenant):
        return []

    async def optional_extra(self, sandbox_id, *, timeout=None):
        return []

    def gaps():
        out = []
        for sync_obj, async_obj, label in _twin_roots():
            out += _async_signature_gaps(sync_obj, async_obj, label)
        return out

    monkeypatch.setattr(aio._AsyncSandboxes, "children", required_extra)
    assert any("(tenant): required by the async twin only" in g for g in gaps())

    monkeypatch.setattr(aio._AsyncSandboxes, "children", optional_extra)
    assert not gaps()


def test_parity_manifest_implemented_on_async_client():
    """The reverse direction: declared in sdk-parity.json, never implemented on
    the async client. Its own test so an installed-package run (no manifest on
    disk) skips visibly here instead of taking the reflection gates down with
    it — or, worse, passing silently."""
    manifest_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 "..", "..", "sdk-parity.json")
    if not os.path.exists(manifest_path):
        pytest.skip("sdk-parity.json not present (installed-package run)")
    with open(manifest_path) as f:
        manifest = json.load(f)
    import platinum.aio as aio
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    roots = {"client": dn, "sandbox": aio.AsyncSandbox(dn, "sbx_x")}
    missing = []
    for root, obj in roots.items():
        for e in manifest[root]:
            cur = obj
            ok = True
            for part in e["py"].split("."):
                if not hasattr(cur, part):
                    ok = False
                    break
                cur = getattr(cur, part)
            if not ok:
                missing.append(f"async {root}.{e['py']}")
    assert not missing, f"async client missing: {missing}"


def test_list_runtime_filter_reaches_the_query_string():
    """runtime= rides next to state=; unset, it is absent rather than 'None'."""
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"rows": [], "total": 0, "has_more": False})
    with Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
        dn.sandboxes.list(runtime="cell")
        dn.sandboxes.list(state="running")
    assert seen[0]["runtime"] == "cell"
    assert "runtime" not in seen[1]


def test_create_runtime_reaches_the_body_and_is_omitted_when_unset():
    seen = []
    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "sbx_1", "state": "provisioning"})
    with Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler)) as dn:
        dn.sandboxes.create(template="pt-base", runtime="cell")
        dn.sandboxes.create(template="pt-base")
    assert seen[0]["runtime"] == "cell"
    assert "runtime" not in seen[1]
