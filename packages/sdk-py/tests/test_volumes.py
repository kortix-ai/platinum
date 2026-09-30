"""Volumes: the upload protocol only (a wrong block offset or a skipped
missing block is silent data loss) plus the typed error mapping."""

import asyncio
import hashlib
import json

import httpx
import pytest

from platinum import (
    AsyncPlatinum, Sandbox, CommitFailedError, ConflictError, Platinum, VolumeBusyError,
    VolumeExistsError, QuotaExceededError,
)

MIB = 1_048_576
VOL = {"id": "vol_01J0000000000000000000000A", "name": "data", "temporary": False, "head_commit_id": "vc_1"}


class FakeGateway:
    """Keeps the org block store and the committed files, like the gateway."""

    def __init__(self, have=()):
        self.store = {hashlib.sha256(b).hexdigest(): b for b in have}
        self.plan = None
        self.files = {}
        self.puts = 0

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p.endswith("/files/upload") and req.method == "POST":
            self.plan = json.loads(req.content)
            need = {s for f in self.plan["files"] for s in f["blocks"]} - set(self.store)
            return httpx.Response(200, json={"upload_id": "vu_1", "missing": sorted(need)})
        if "/blocks/" in p:
            sha = p.rsplit("/", 1)[1]
            assert hashlib.sha256(req.content).hexdigest() == sha
            self.store[sha] = req.content
            self.puts += 1
            return httpx.Response(204)
        if p.endswith("/commit"):
            for f in self.plan["files"]:
                self.files[f["path"]] = b"".join(self.store[s] for s in f["blocks"])
            return httpx.Response(200, json={"commit_id": "vc_2", "outcome": "fast", "head_commit_id": "vc_2",
                                             "overwritten": [], "skipped": [], "files": len(self.plan["files"])})
        return httpx.Response(200, json=VOL)


CASES = [
    # (name, files {dst: bytes}, blocks already in the store, expected PUTs)
    ("empty file", {"/e": b""}, [], 0),
    ("sub-block tail", {"/a": b"x" * 10}, [], 1),
    ("exact block + tail", {"/b": b"a" * MIB + b"b" * 5}, [], 2),
    ("dedupe within a file", {"/c": b"z" * (3 * MIB)}, [], 1),
    ("dedupe against the store", {"/d": b"q" * MIB + b"r" * 7}, [b"q" * MIB], 1),
    ("two files", {"/f/1": b"1" * (MIB + 1), "/f/2": b"2" * 3}, [], 3),
]


@pytest.mark.parametrize("name,files,have,puts", CASES, ids=[c[0] for c in CASES])
def test_upload_round_trips_bytes(name, files, have, puts, tmp_path):
    gw = FakeGateway(have)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw))
    vol = dn.volumes.get("data")
    with vol.files.upload(overwrite=True) as up:
        for i, (dst, data) in enumerate(files.items()):
            if i % 2:
                up.file(data, dst)
            else:
                local = tmp_path / f"f{i}"
                local.write_bytes(data)
                up.file(str(local), dst)
    assert gw.files == files
    assert gw.puts == puts
    assert up.result["uploaded_blocks"] == puts
    assert gw.plan["overwrite"] is True


def test_dir_upload_never_follows_a_symlink(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "host.env").write_bytes(b"SECRET=1")
    tree = tmp_path / "tree"
    (tree / "sub").mkdir(parents=True)
    (tree / "sub" / "a.txt").write_bytes(b"a")
    (tree / "leak").symlink_to(outside / "host.env")
    (tree / "sub" / "leakdir").symlink_to(outside)
    gw = FakeGateway()
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw))
    with dn.volumes.get("data").files.upload() as up:
        up.dir(str(tree), "/t")
    assert gw.files == {"/t/sub/a.txt": b"a"}


def test_async_upload_round_trips_bytes():
    files = {"/x": b"a" * MIB + b"tail", "/y": b"b" * 3}
    gw = FakeGateway()

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw)) as dn:
            vol = await dn.volumes.get("data")
            return await vol.files.upload(lambda up: [up.file(d, p) for p, d in files.items()])

    r = asyncio.run(go())
    assert gw.files == files and r["files"] == 2 and r["uploaded_blocks"] == 3


ERRORS = [
    (409, {"code": "volume_busy", "holders": [{"pid": 7, "comm": "vim", "kind": "fd", "path": "/data/a"}]},
     VolumeBusyError, lambda e: e.holders[0]["pid"] == 7),
    (409, {"code": "volume_exists", "name": "data"}, VolumeExistsError, lambda e: e.volume_name == "data"),
    (403, {"code": "quota_exceeded", "limit": "volumes", "max": 3}, QuotaExceededError, lambda e: e.max == 3),
]


@pytest.mark.parametrize("status,body,cls,check", ERRORS)
def test_volume_errors_are_typed(status, body, cls, check):
    dn = Platinum(token="t", api_url="http://t",
                  transport=httpx.MockTransport(lambda r: httpx.Response(status, json=body)))
    with pytest.raises(cls) as ei:
        dn.volumes.get("data")
    assert check(ei.value)
    if status == 409:
        assert isinstance(ei.value, ConflictError)


def test_commit_failed_is_retried_then_raised(monkeypatch):
    monkeypatch.setattr("platinum._volumes.time.sleep", lambda s: None)
    calls = []

    def h(r):
        calls.append(r)
        return httpx.Response(503, json={"code": "commit_failed", "retryable": True})

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(CommitFailedError):
        Sandbox(dn, "sbx_1").volumes.get("/data").commit()
    assert len(calls) == 4
    assert calls[0].url.raw_path == b"/v1/sandboxes/sbx_1/volumes/%2Fdata/commit"


def _busy_temp(r: httpx.Request) -> httpx.Response:
    if r.method == "POST" and r.url.path == "/v1/volumes":
        return httpx.Response(201, json={**VOL, "temporary": True})
    if r.method == "DELETE":
        return httpx.Response(409, json={"code": "volume_busy", "error": "mounted", "mounts": []})
    return httpx.Response(200, json={})


def test_close_refused_keeps_the_heartbeat_but_leaving_with_stops_it():
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_busy_temp))
    vol = dn.volumes.temp()
    with pytest.raises(VolumeBusyError):
        vol.close()
    assert vol._hb_stop is not None  # still beating: detach, then close again
    with pytest.raises(VolumeBusyError):
        with vol:
            pass
    assert vol._hb_stop is None  # out of scope: nobody can close it again


def test_async_leaving_with_stops_the_heartbeat_when_the_close_is_refused():
    async def run():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(_busy_temp)) as dn:
            holder = dn.volumes.temp()
            with pytest.raises(VolumeBusyError):
                async with holder as vol:
                    assert vol._hb is not None
            assert vol._hb is None
    asyncio.run(run())
