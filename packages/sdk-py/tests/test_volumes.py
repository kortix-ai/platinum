"""Volumes: the upload protocol only (a wrong block offset or a skipped
missing block is silent data loss) plus the typed error mapping."""

import asyncio
import hashlib
import json
from types import SimpleNamespace

import httpx
import pytest

from platinum import (
    AsyncPlatinum, Sandbox, CommitFailedError, ConflictError, NotFoundError, Platinum, VolumeBusyError,
    VolumeExistsError, QuotaExceededError, VolumeNotFoundError, ValidationError, PlatinumTimeoutError,
)
from platinum.aio import AsyncSandbox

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


_COMMIT_RESULT = {"commit_id": "vc_2", "outcome": "fast", "head_commit_id": "vc_2", "overwritten": [],
                  "skipped": [], "overwritten_count": 0, "duration_ms": 1}


def _running_commit(running):
    reqs = []

    def h(r):
        reqs.append((json.loads(r.content), r.headers.get("prefer")))
        if len(reqs) <= running:
            return httpx.Response(202, json={"command_id": "cmd_1", "state": "running"})
        return httpx.Response(200, json=_COMMIT_RESULT)

    return h, reqs


def test_commit_202_is_polled_by_command_id():
    h, reqs = _running_commit(2)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert Sandbox(dn, "sbx_1").volumes.get("/data").commit() == _COMMIT_RESULT
    assert [b for b, _ in reqs] == [{"wait": True}, {"wait": True, "command_id": "cmd_1"}, {"wait": True, "command_id": "cmd_1"}]
    assert reqs[0][1] == "respond-async, wait=20"


def test_commit_202_respects_the_callers_timeout():
    h, reqs = _running_commit(10 ** 9)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(PlatinumTimeoutError) as ei:
        Sandbox(dn, "sbx_1").volumes.get("/data").commit(timeout=1.5)
    assert ei.value.body == {"command_id": "cmd_1"}
    assert reqs[0][1] == "respond-async, wait=1"


def test_async_commit_202_is_polled_by_command_id():
    h, reqs = _running_commit(1)

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as dn:
            return await AsyncSandbox(dn, "sbx_1").volumes.get("/data").commit()

    assert asyncio.run(go()) == _COMMIT_RESULT
    assert [b for b, _ in reqs] == [{"wait": True}, {"wait": True, "command_id": "cmd_1"}]


_PULL_RESULT = {"commit": None, "head_commit_id": "vc_3", "mounted_commit_id": "vc_3", "generation": 2}


def _running_pull(running):
    reqs = []

    def h(r):
        assert r.url.raw_path == b"/v1/sandboxes/sbx_1/volumes/%2Fdata/pull"
        reqs.append((json.loads(r.content), r.headers.get("prefer")))
        if len(reqs) <= running:
            return httpx.Response(202, json={"command_id": "cmd_9", "state": "running"})
        return httpx.Response(200, json=_PULL_RESULT)

    return h, reqs


def test_pull_202_is_polled_by_command_id():
    h, reqs = _running_pull(2)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert Sandbox(dn, "sbx_1").volumes.get("/data").pull() == _PULL_RESULT
    assert [b for b, _ in reqs] == [{}, {"command_id": "cmd_9"}, {"command_id": "cmd_9"}]
    assert reqs[0][1] == "respond-async, wait=20"


def test_pull_202_respects_the_callers_timeout():
    h, reqs = _running_pull(10 ** 9)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(PlatinumTimeoutError) as ei:
        Sandbox(dn, "sbx_1").volumes.get("/data").pull(timeout=1.5)
    assert ei.value.body == {"command_id": "cmd_9"}
    assert reqs[0][1] == "respond-async, wait=1"


def test_async_pull_202_is_polled_by_command_id():
    h, reqs = _running_pull(1)

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as dn:
            return await AsyncSandbox(dn, "sbx_1").volumes.get("/data").pull()

    assert asyncio.run(go()) == _PULL_RESULT
    assert [b for b, _ in reqs] == [{}, {"command_id": "cmd_9"}]


_LEAVING = {"id": "vm_1", "volume_id": VOL["id"], "state": "unmounting", "generation": 2,
            "last_commit_id": "vc_2"}
_DETACHING = (202, {"commit": None, "mount": _LEAVING, "command_id": "cmd_7"})
_GONE = (404, {"code": "mount_not_found", "error": "mount not found"})
#: Newest first: another sandbox's commit on the head, this mount's beside it, and an older one of this mount.
_COMMITS = [
    {"id": i, "on_head": on_head, "author": {"kind": "sandbox", "id": "sbx_1", "mount_id": mount},
     "overwritten_count": 3, "stats": {"duration_ms": 30_000}}
    for i, on_head, mount in (("vc_4", True, "vm_2"), ("vc_3", False, "vm_1"), ("vc_2", True, "vm_1"))]
_HISTORY = (200, {"next_cursor": None, "commits": _COMMITS})
_REPLACED = [{"path": "/a", "reason": "newer_remote_replaced"}]
_READ = (200, {**_COMMITS[1], "overwritten": _REPLACED, "skipped": []})


@pytest.fixture(params=["sync", "async"])
def detach(request, monkeypatch):
    """``detach(answers, **options)``: what ``/data``'s detach returned or raised, and the requests it
    made. Each gets the next answer: a mount state, or a status and a body."""
    async def no_wait(_s):
        pass

    monkeypatch.setattr("platinum._volumes.time.sleep", lambda s: None)
    monkeypatch.setattr("platinum._volumes.asyncio.sleep", no_wait)

    def run(answers, **options):
        left, calls = list(answers), []

        def h(r):
            calls.append(f"{r.method} {r.url.raw_path.decode().replace('/v1/', '')}")
            a = left.pop(0) if len(left) > 1 else left[0]
            a = a(r) if callable(a) else a
            status, body = (200, {**_LEAVING, "state": a}) if isinstance(a, str) else a
            return httpx.Response(status, json=body)

        async def go():
            async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as dn:
                return await AsyncSandbox(dn, "sbx_1").volumes.detach("/data", **options)

        try:
            if request.param == "async":
                return asyncio.run(go()), calls
            dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
            return Sandbox(dn, "sbx_1").volumes.detach("/data", **options), calls
        except Exception as e:
            return e, calls

    return run


def test_detach_202_is_followed_until_the_volume_is_out(detach):
    r, calls = detach([_DETACHING, "unmounting", "unmounting", _GONE, _HISTORY, _READ])
    assert r == {"commit": {"commit_id": "vc_3", "outcome": "queued", "head_commit_id": "vc_4", "overwritten": _REPLACED,
                            "skipped": [], "overwritten_count": 3, "duration_ms": 30_000}}
    look = "GET sandboxes/sbx_1/volumes/vm_1"
    assert calls == ["DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true", look, look, look,
                     f"GET volumes/{VOL['id']}/commits?limit=200&include_side=true",
                     f"GET volumes/{VOL['id']}/commits/vc_3"]


def test_detach_of_a_mount_that_says_mounted_meanwhile_still_names_the_commit(detach):
    # The first try saved vc_3, so the mount already has it when the second one is under way.
    again = (202, {**_DETACHING[1], "mount": {**_LEAVING, "last_commit_id": "vc_3"}})
    r, calls = detach([_DETACHING, "mounted", again, "mounted", (200, {"commit": None}), _HISTORY, _READ])
    assert r["commit"]["commit_id"] == "vc_3" and len([c for c in calls if c.startswith("DELETE")]) == 3
    merged = {"commit": {"commit_id": "vc_5", "outcome": "merged"}}
    assert detach([_DETACHING, "mounted", (200, merged)])[0] == merged


def test_detach_that_did_not_go_through_is_sent_once_more_and_says_why(detach):
    busy = (409, {"code": "volume_busy", "holders": [{"pid": 7, "comm": "vim", "kind": "fd", "path": "/data/a"}]})
    e, calls = detach([_DETACHING, "unmounting", "mounted", busy])
    assert isinstance(e, VolumeBusyError) and e.holders[0]["pid"] == 7
    assert [c for c in calls if c.startswith("DELETE")] == [
        "DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true", "DELETE sandboxes/sbx_1/volumes/vm_1?commit=true"]


def test_detach_202_respects_the_callers_timeout(detach):
    e, _ = detach([_DETACHING, "unmounting"], timeout=0.05)
    assert isinstance(e, PlatinumTimeoutError) and e.body == {"command_id": "cmd_7"}


def test_detach_names_no_commit_without_one_asked_for_or_a_history_it_can_read(detach):
    r, calls = detach([_DETACHING, _GONE], commit=False)
    assert r == {"commit": None} and len(calls) == 2
    assert detach([_DETACHING, _GONE, (403, {"code": "forbidden"})])[0] == {"commit": None}
    assert detach([_DETACHING, _GONE, _HISTORY, (403, {"code": "forbidden"})])[0] == {"commit": None}


@pytest.mark.parametrize("commit", [True, False])
def test_detach_leaves_a_mount_that_a_later_start_of_the_sandbox_made(detach, commit):
    e, calls = detach([_DETACHING, (200, {**_LEAVING, "state": "mounted", "generation": 3})], commit=commit)
    assert isinstance(e, ConflictError) and e.code == "detach_interrupted"
    assert len([c for c in calls if c.startswith("DELETE")]) == 1


def test_detach_does_not_name_a_commit_the_mount_made_before(detach):
    saved = (202, {**_DETACHING[1], "mount": {**_LEAVING, "last_commit_id": "vc_3"}})
    r, calls = detach([saved, _GONE, _HISTORY, _READ])
    assert r == {"commit": None} and len(calls) == 3


def test_detach_names_a_commit_that_landed_before_the_202_when_it_is_no_older_than_the_detach(detach):
    # As the API answers after 20 s: the mount already names it, whoever made it.
    began = (202, {**_DETACHING[1], "mount": {**_LEAVING, "last_commit_id": "vc_3"}, "started_at": "2027-01-02T10:00:00.500Z"})

    def made(at):
        return (200, {"next_cursor": None, "commits": [{**c, "created_at": at} for c in _COMMITS]})

    assert detach([began, _GONE, made("2027-01-02T10:00:00.500Z"), _READ])[0]["commit"]["commit_id"] == "vc_3"
    assert detach([began, _GONE, made("2027-01-02T10:00:00.499Z"), _READ])[0] == {"commit": None}
    # Sent again: what the first try saved counts as well.
    again = (202, {**began[1], "started_at": "2027-01-02T10:05:00.000Z"})
    r, _ = detach([began, "mounted", again, _GONE, made("2027-01-02T10:01:00.000Z"), _READ])
    assert r["commit"]["commit_id"] == "vc_3"


def test_detach_raises_for_a_sandbox_that_is_gone(detach):
    e, _ = detach([_DETACHING, (404, {"code": "sandbox_not_found", "error": "no"})])
    assert isinstance(e, NotFoundError) and e.code == "sandbox_not_found"


def test_detach_waits_for_a_mount_whose_host_is_lost(detach):
    r, calls = detach([_DETACHING, "unmounting", "lost", "lost", "unmounting", _GONE, _HISTORY, _READ])
    assert r["commit"]["commit_id"] == "vc_3" and len([c for c in calls if c.startswith("DELETE")]) == 1


def test_detach_keeps_the_note_of_the_last_answer(detach):
    note = "run as root in the sandbox: chattr -i /data"
    noted = (202, {**_DETACHING[1], "note": note})
    assert detach([_DETACHING, "mounted", (200, {"commit": None, "note": note}),
                   (200, {"next_cursor": None, "commits": []})])[0] == {"commit": None, "note": note}
    assert detach([noted, _GONE], commit=False)[0] == {"commit": None, "note": note}
    r, _ = detach([noted, _GONE, _HISTORY, _READ])
    assert r["commit"]["commit_id"] == "vc_3" and r["note"] == note


#: The detach goes on by itself: its host is lost, or it ended half done.
_GOES_ON = (503, {"code": "unavailable", "error": "the detach goes on by itself", "retryable": True, "retry_after": 0})


def _deletes(calls):
    return len([c for c in calls if c.startswith("DELETE")])


def test_detach_503_that_says_it_goes_on_is_followed_like_a_202(detach):
    r, calls = detach([_GOES_ON, "lost", "lost", "unmounting", _GONE, _HISTORY, _READ])
    look = "GET sandboxes/sbx_1/volumes/vm_1"
    assert r["commit"]["commit_id"] == "vc_3"
    assert calls[:5] == ["DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true", "GET sandboxes/sbx_1/volumes/%2Fdata",
                         look, look, look]
    # The one sent after the wait, as well.
    r, calls = detach([_DETACHING, "mounted", _GOES_ON, "unmounting", "unmounting", _GONE, _HISTORY, _READ])
    assert r["commit"]["commit_id"] == "vc_3" and _deletes(calls) == 2


def test_detach_after_such_a_503_names_only_a_commit_the_mount_got_later(detach):
    saved = (200, {**_LEAVING, "last_commit_id": "vc_3"})
    assert detach([_GOES_ON, saved, _GONE, _HISTORY, _READ])[0] == {"commit": None}
    # Over before the first look: nothing tells which commit was its own.
    r, calls = detach([_GOES_ON, _GONE])
    assert r == {"commit": None} and len(calls) == 2


def test_detach_after_such_a_503_ends_the_wait_as_after_a_202(detach):
    e, calls = detach([_GOES_ON, "unmounting", (200, {**_LEAVING, "state": "mounted", "generation": 3})])
    assert isinstance(e, ConflictError) and e.code == "detach_interrupted" and _deletes(calls) == 1
    e, _ = detach([_GOES_ON, (404, {"code": "sandbox_not_found", "error": "no"})])
    assert isinstance(e, NotFoundError) and e.code == "sandbox_not_found"
    e, calls = detach([_GOES_ON, "lost"], timeout=0.05)
    assert isinstance(e, PlatinumTimeoutError) and _deletes(calls) == 1


def test_detach_503_without_a_detach_that_runs_stays_an_error(detach):
    # No object storage: not marked retryable. The client's own retries, then the error.
    e, calls = detach([(503, {"code": "unavailable", "error": "volumes need object storage"})])
    assert e.status == 503 and _deletes(calls) == len(calls)
    # The mount is there as before: sent again as often as the client retries.
    e, calls = detach([_GOES_ON, "mounted"] * 4)
    assert e.status == 503 and _deletes(calls) == 4
    assert detach([_GOES_ON, "mounted", (200, {"commit": None})])[0] == {"commit": None}


def test_detach_sends_nothing_past_the_callers_timeout_and_no_request_outlasts_it(detach, monkeypatch):
    clock, waits = [1000.0], []

    def answer(r):
        waits.append(r.extensions["timeout"]["read"])
        clock[0] += 3
        return _DETACHING if r.method == "DELETE" else (200, _LEAVING)

    # The SDK's own clocks only: an event loop runs on the real one.
    monkeypatch.setattr("platinum._volumes.time", SimpleNamespace(monotonic=lambda: clock[0], sleep=lambda s: None))
    monkeypatch.setattr("platinum._retry.runtime.now", lambda: clock[0])
    e, calls = detach([answer], timeout=5)
    assert isinstance(e, PlatinumTimeoutError) and e.body == {"command_id": "cmd_7"}
    assert waits == [5, 2] and len(calls) == 2

    def hang(r):
        clock[0] += 5
        raise httpx.ReadTimeout("slow", request=r)

    e, calls = detach([hang], timeout=5)
    assert isinstance(e, PlatinumTimeoutError) and e.body == {"command_id": None} and len(calls) == 1


_PUBLISH = {"commit_id": "vc_3", "head_commit_id": "vc_3",
            "commits": [{"mount_id": "vm_1", "sandbox_id": "sbx_1", "commit_id": "vc_3", "outcome": "fast"}]}


def _running_publish(running):
    reqs = []

    def h(r):
        if r.method == "GET":
            return httpx.Response(200, json=VOL)
        reqs.append((json.loads(r.content), r.headers.get("prefer")))
        if len(reqs) <= running:
            return httpx.Response(202, json={"state": "running", "command_ids": ["cmd_1", "cmd_2"]})
        return httpx.Response(200, json=_PUBLISH)

    return h, reqs


def test_publish_202_is_polled_by_command_ids():
    h, reqs = _running_publish(2)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert dn.volumes.get("data").commit(mount_id="vm_1") == _PUBLISH
    assert [b for b, _ in reqs] == [{"mount_id": "vm_1"}, {"command_ids": ["cmd_1", "cmd_2"]}, {"command_ids": ["cmd_1", "cmd_2"]}]
    assert reqs[0][1] == "respond-async, wait=20"


def test_publish_202_respects_the_callers_timeout():
    h, _ = _running_publish(10 ** 9)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(PlatinumTimeoutError) as ei:
        dn.volumes.get("data").commit(timeout=1.5)
    assert ei.value.body == {"command_ids": ["cmd_1", "cmd_2"]}


def test_async_publish_202_is_polled_by_command_ids():
    h, reqs = _running_publish(1)

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as dn:
            return await (await dn.volumes.get("data")).commit()

    assert asyncio.run(go()) == _PUBLISH
    assert [b for b, _ in reqs] == [{}, {"command_ids": ["cmd_1", "cmd_2"]}]


class FlakyGateway(FakeGateway):
    """The org's upload slots are full for the first plan, and every block
    fails once (a 503, then a dropped connection) before it sticks."""

    def __init__(self):
        super().__init__()
        self.plans = 0
        self.failed = set()
        self.cancelled = []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p.endswith("/files/upload") and req.method == "POST":
            self.plans += 1
            if self.plans == 1:
                return httpx.Response(429, json={"code": "rate_limited", "retryable": True}, headers={"retry-after": "1"})
        if req.method == "DELETE":
            self.cancelled.append(p)
            return httpx.Response(200, json={"cancelled": True})
        if "/blocks/" in p and p not in self.failed:
            self.failed.add(p)
            if len(self.failed) % 2:
                return httpx.Response(503, json={"code": "unavailable"})
            raise httpx.ReadTimeout("slow link", request=req)
        return super().__call__(req)


def test_upload_retries_refused_plans_and_failed_blocks(monkeypatch):
    monkeypatch.setattr("platinum._volumes.time.sleep", lambda s: None)
    data = bytearray(b"a" * MIB + b"b" * MIB + b"c" * 10)
    gw = FlakyGateway()
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw))
    r = dn.volumes.get("data").files.upload(lambda up: up.file(data, "/big"))
    assert gw.files == {"/big": bytes(data)} and r["uploaded_blocks"] == 3 and gw.plans == 2 and not gw.cancelled

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(agw)) as adn:
            return await (await adn.volumes.get("data")).files.upload(lambda up: up.file(data, "/big"))

    agw = FlakyGateway()
    r = asyncio.run(go())
    assert agw.files == {"/big": bytes(data)} and r["uploaded_blocks"] == 3 and agw.plans == 2


def test_failed_upload_cancels_its_plan():
    gw = FlakyGateway()
    gw.plans = 1  # no refusal

    def h(req):
        if "/blocks/" in req.url.path:
            return httpx.Response(400, json={"code": "bad_request", "error": "hash mismatch"})
        return gw(req)

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(Exception):
        dn.volumes.get("data").files.upload(lambda up: up.file(b"x" * 10, "/x"))
    assert gw.cancelled == [f"/v1/volumes/{VOL['id']}/files/upload/vu_1"]


class RemovesGateway(FlakyGateway):
    """Counts the removes a plan holds, as the API does, or not (`counts`
    False), as an API that predates removes answers."""

    def __init__(self, counts):
        super().__init__()
        self.plans = 1  # no refusal
        self.counts = counts
        self.commits = 0

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p.endswith("/files/upload") and req.method == "POST":
            self.plan = json.loads(req.content)
            need = {s for f in self.plan["files"] for s in f["blocks"]} - set(self.store)
            answer = {"upload_id": "vu_1", "missing": sorted(need)}
            if self.counts and self.plan.get("removes"):
                answer["removes"] = len(self.plan["removes"])
            return httpx.Response(200, json=answer)
        if p.endswith("/commit"):
            self.commits += 1
        return super().__call__(req)


def test_remove_sends_removes_in_the_plan_of_one_commit():
    """A rename plus an edit is one upload; an API that does not count the
    removes is refused, and its plan is cancelled before any commit."""
    fill = lambda up: up.remove("/a.txt").file(b"b" * 5, "/b.txt").file(b"c" * 3, "/c.txt")  # noqa: E731
    gw = RemovesGateway(counts=True)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw))
    r = dn.volumes.get("data").files.upload(fill, overwrite=True)
    assert gw.plan["removes"] == ["/a.txt"] and [f["path"] for f in gw.plan["files"]] == ["/b.txt", "/c.txt"]
    assert gw.commits == 1 and r["commit_id"] == "vc_2" and not gw.cancelled

    old = RemovesGateway(counts=False)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(old))
    with pytest.raises(ConflictError) as e:
        dn.volumes.get("data").files.upload(fill, overwrite=True)
    assert e.value.code == "removes_unsupported"
    assert old.commits == 0 and old.cancelled == [f"/v1/volumes/{VOL['id']}/files/upload/vu_1"]

    async def go(gw):
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw)) as adn:
            return await (await adn.volumes.get("data")).files.upload(fill, overwrite=True)

    agw = RemovesGateway(counts=True)
    asyncio.run(go(agw))
    assert agw.plan["removes"] == ["/a.txt"] and agw.commits == 1
    aold = RemovesGateway(counts=False)
    with pytest.raises(ConflictError):
        asyncio.run(go(aold))
    assert aold.commits == 0 and aold.cancelled == [f"/v1/volumes/{VOL['id']}/files/upload/vu_1"]

    # An upload without removes sends no removes field.
    plain = FakeGateway()
    Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(plain)).volumes.get("data").files.upload(
        lambda up: up.file(b"x", "/x"))
    assert "removes" not in plain.plan


class BaseIdGateway(FlakyGateway):
    """Echoes base_id in the plan answer (`mode` "echo"), or not ("no-echo",
    as an API that does not check it answers), or answers the commit 409
    head_moved with the upload released ("head-moved")."""

    def __init__(self, mode):
        super().__init__()
        self.plans = 1  # no refusal
        self.mode = mode
        self.commit = None
        self.commits = 0

    def __call__(self, req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p.endswith("/files/upload") and req.method == "POST":
            self.plan = json.loads(req.content)
            need = {s for f in self.plan["files"] for s in f["blocks"]} - set(self.store)
            answer = {"upload_id": "vu_1", "missing": sorted(need)}
            if self.mode != "no-echo" and "base_id" in self.plan:
                answer["base_id"] = self.plan["base_id"]
            return httpx.Response(200, json=answer)
        if p.endswith("/commit"):
            self.commits += 1
            self.commit = json.loads(req.content)
            if self.mode == "head-moved":
                return httpx.Response(409, json={"code": "head_moved", "error": "the volume head moved",
                                                 "head_commit_id": "vc_9", "upload_released": True})
        return super().__call__(req)


def test_base_id_rides_on_the_plan_and_the_commit():
    """base_id goes on the plan and the commit; an API that does not echo it is
    refused and its plan cancelled; head_moved is raised with no cancel."""
    fill = lambda up: up.file(b"k" * 4, "/k.txt")  # noqa: E731
    path = f"/v1/volumes/{VOL['id']}/files/upload/vu_1"

    gw = BaseIdGateway("echo")
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw))
    r = dn.volumes.get("data").files.upload(fill, overwrite=True, base_id="vc_1")
    assert gw.plan["base_id"] == "vc_1" and gw.commit == {"base_id": "vc_1"}
    assert r["commit_id"] == "vc_2" and not gw.cancelled

    old = BaseIdGateway("no-echo")
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(old))
    with pytest.raises(ConflictError) as e:
        dn.volumes.get("data").files.upload(fill, overwrite=True, base_id="vc_1")
    assert e.value.code == "base_id_unsupported"
    assert old.commits == 0 and old.cancelled == [path]

    moved = BaseIdGateway("head-moved")
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(moved))
    with pytest.raises(ConflictError) as e:
        with dn.volumes.get("data").files.upload(overwrite=True, base_id="vc_1") as up:
            fill(up)
    assert e.value.code == "head_moved" and moved.commits == 1 and not moved.cancelled

    async def go(gw):
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(gw)) as adn:
            return await (await adn.volumes.get("data")).files.upload(fill, overwrite=True, base_id="vc_1")

    agw = BaseIdGateway("echo")
    asyncio.run(go(agw))
    assert agw.plan["base_id"] == "vc_1" and agw.commit == {"base_id": "vc_1"}
    aold = BaseIdGateway("no-echo")
    with pytest.raises(ConflictError):
        asyncio.run(go(aold))
    assert aold.commits == 0 and aold.cancelled == [path]

    # Without base_id neither call carries one.
    plain = BaseIdGateway("echo")
    Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(plain)).volumes.get("data").files.upload(
        lambda up: up.file(b"x", "/x"))
    assert "base_id" not in plain.plan and plain.commit == {}


class FakeFiles:
    """Answers files calls with a new head each time and pages listings."""

    def __init__(self):
        self.head = 1
        self.calls = []

    def __call__(self, r: httpx.Request) -> httpx.Response:
        self.calls.append(r)
        p = r.url.path
        if p.endswith("/files") and r.method == "GET":
            first = "cursor" not in r.url.params
            e = [{"path": "/a" if first else "/b", "type": "file", "size": 1, "mtime": 0}]
            return httpx.Response(200, json={"entries": e, "next_cursor": "c1" if first else None,
                                             "commit_id": f"vc_{self.head}"})
        if "/files" in p:
            self.head += 1
            h = f"vc_{self.head}"
            return httpx.Response(200, json={"commit_id": h, "outcome": "fast", "head_commit_id": h,
                                             "overwritten": [], "skipped": [], "overwritten_count": 0})
        if p.endswith("X"):
            return httpx.Response(404, json={"code": "volume_not_found", "error": "volume not found"})
        if r.method == "POST" and p == "/v1/volumes":
            return httpx.Response(400, json={"code": "bad_request", "error": 'sync_mode must be "drive" or "git"'})
        return httpx.Response(200, json=VOL)


def test_volume_handle_semantics():
    fk = FakeFiles()
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(fk))
    vol = dn.volumes.get("data")
    # write takes text or bytes only
    for bad in (5, {}, None, [1]):
        with pytest.raises(TypeError):
            vol.files.write("/x", bad)
    assert not [c for c in fk.calls if c.method == "PUT"]
    # head follows write, copy, move, remove
    vol.files.write("/a", "x")
    assert vol.head_commit_id == "vc_2"
    vol.files.copy("/a", "/b")
    vol.files.move("/b", "/c")
    vol.files.remove("/c")
    assert vol.head_commit_id == "vc_5"
    # later list pages read the first page's commit
    fk.head = 9
    assert [e["path"] for e in vol.files.list("/")] == ["/a", "/b"]
    pages = [c for c in fk.calls if c.url.path.endswith("/files") and c.method == "GET"]
    assert "at" not in pages[0].url.params and pages[1].url.params["at"] == "vc_9"
    # open by id never creates; a bad sync_mode is the server's ValidationError
    with pytest.raises(VolumeNotFoundError):
        dn.volumes.open("vol_" + "0" * 25 + "X")
    assert fk.calls[-1].method == "GET"
    with pytest.raises(ValidationError):
        dn.volumes.create("v", sync_mode="bogus")


def _flaky_attach():
    """503 once (prod: "database connection reset, retry"), then the mount."""
    calls = []

    def h(req: httpx.Request) -> httpx.Response:
        calls.append(req.url.path)
        if len(calls) == 1:
            return httpx.Response(503, json={"error": "database connection reset, retry", "code": "unavailable"})
        return httpx.Response(200, json={"id": "vm_1", "mount_path": "/data", "state": "mounted"})
    return h, calls


def test_attach_retries_a_refused_request():
    # The API replays an identical attach, so the retry returns the same mount.
    h, calls = _flaky_attach()
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert Sandbox(dn, "sbx_1").volumes.attach("/data", "data")["id"] == "vm_1"
    assert len(calls) == 2


def test_async_attach_retries_a_refused_request():
    from platinum import AsyncSandbox
    h, calls = _flaky_attach()

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as dn:
            return await AsyncSandbox(dn, "sbx_1").volumes.attach("/data", "data")

    assert asyncio.run(go())["id"] == "vm_1"
    assert len(calls) == 2


def test_attach_does_not_retry_a_409():
    calls = []

    def h(req: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(409, json={"error": "mount path /data is used by /data", "code": "path_exists"})
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    with pytest.raises(Exception):
        Sandbox(dn, "sbx_1").volumes.attach("/data", "data")
    assert len(calls) == 1


def test_share_is_sent_only_when_asked_for():
    from platinum._volumes import VolumeMountSpec, serialize_volume_mounts
    spec = VolumeMountSpec("data").share("node").subdir("/u").read_only()
    assert spec.to_json() == {"volume": "data", "read_only": True, "subdir": "/u", "share": "node"}
    assert "share" not in VolumeMountSpec("data").subdir("/u").to_json()
    with pytest.raises(ValidationError):
        VolumeMountSpec("data").share("cluster")
    assert serialize_volume_mounts({"/a": spec, "/b": "data"}) == {
        "/a": {"volume": "data", "read_only": True, "subdir": "/u", "share": "node"},
        "/b": {"volume": "data", "read_only": False, "subdir": ""},
    }


def test_share_fallback_is_sent_only_when_asked_for():
    from platinum._volumes import VolumeMountSpec
    spec = VolumeMountSpec("data").share("node", "refuse").subdir("/u").read_only()
    assert spec.to_json() == {"volume": "data", "read_only": True, "subdir": "/u", "share": "node", "share_fallback": "refuse"}
    assert "share_fallback" not in VolumeMountSpec("data").share("node").to_json()
    with pytest.raises(ValidationError):
        VolumeMountSpec("data").share("node", "maybe")


def test_optional_sends_required_false_and_survives_the_other_builders():
    from platinum._volumes import VolumeMountSpec, _attach_body, serialize_volume_mounts
    spec = VolumeMountSpec("data").optional().subdir("/Company").share("node").read_only()
    assert spec.to_json() == {"volume": "data", "read_only": True, "subdir": "/Company", "share": "node", "required": False}
    assert "required" not in VolumeMountSpec("data").subdir("/u").to_json()
    assert serialize_volume_mounts({"/drives/company": VolumeMountSpec("data").subdir("/Company").optional(), "/b": "data"}) == {
        "/drives/company": {"volume": "data", "read_only": False, "subdir": "/Company", "required": False},
        "/b": {"volume": "data", "read_only": False, "subdir": ""},
    }
    assert _attach_body("/drives/company", "data", required=False) == {
        "volume": "data", "read_only": False, "subdir": "", "required": False, "mount_path": "/drives/company"}
    assert "required" not in _attach_body("/d", "data")


def test_attach_takes_share_fallback_and_reads_stale():
    bodies = []

    def h(req: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "vm_1", "mount_path": "/data", "state": "mounted", "share": "node",
                                         "share_effective": "private", "share_fallback_reason": "flag_off",
                                         "stale": False, "durability": "commit"})
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    m = Sandbox(dn, "sbx_1").volumes.attach("/data", "data", share="node", share_fallback="private")
    assert bodies[-1] == {"volume": "data", "read_only": False, "subdir": "", "share": "node", "share_fallback": "private", "mount_path": "/data"}
    assert (m["stale"], m["durability"]) == (False, "commit")
    with pytest.raises(ValidationError):
        Sandbox(dn, "sbx_1").volumes.attach("/data", "data", share="node", share_fallback="maybe")


def test_attach_takes_share():
    bodies = []

    def h(req: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(req.content))
        return httpx.Response(201, json={"id": "vm_1", "mount_path": "/data", "state": "mounted",
                                         "share": "node", "share_effective": "private", "share_fallback_reason": "flag_off"})
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    m = Sandbox(dn, "sbx_1").volumes.attach("/data", "data", share="node")
    assert bodies[-1] == {"volume": "data", "read_only": False, "subdir": "", "share": "node", "mount_path": "/data"}
    assert m["share_effective"] == "private"
    Sandbox(dn, "sbx_1").volumes.attach("/data", "data")
    assert "share" not in bodies[-1]
    with pytest.raises(ValidationError):
        Sandbox(dn, "sbx_1").volumes.attach("/data", "data", share="cluster")


def test_volume_health_reads_the_verdict():
    seen = []
    stuck = {"volume_id": VOL["id"], "status": "stuck", "reason": "gateway_lock_held",
             "reasons": [{"code": "gateway_lock_held", "severity": "stuck", "message": "held", "since": None, "age_seconds": 300}]}

    def h(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.url.path, dict(req.url.params)))
        return httpx.Response(200, json=stuck if req.url.path.endswith("/health") else VOL)
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    vol = dn.volumes.get("data")
    assert vol.health()["reason"] == "gateway_lock_held"
    assert seen[-1] == ("GET", f"/v1/volumes/{VOL['id']}/health", {})
    vol.health(probe=False)
    assert seen[-1][2] == {"probe": "false"}

    async def run():
        adn = AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
        avol = await adn.volumes.get("data")
        return await avol.health(probe=False)
    assert asyncio.run(run())["status"] == "stuck"
    assert seen[-1][2] == {"probe": "false"}


def test_create_type():
    """type goes on the wire only when given and reads back; a volume the API names no type for is block."""
    bodies = []

    def h(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content or b"{}")
        bodies.append(body)
        return httpx.Response(201, json={**VOL, **({"type": body["type"]} if "type" in body else {})})

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert dn.volumes.create("data").type == "block"
    assert dn.volumes.create("data", type="sharedfs").type == "sharedfs"
    assert dn.volumes.create("data", type="block", sync_mode="git").type == "block"
    assert bodies == [{"name": "data"}, {"name": "data", "type": "sharedfs"}, {"name": "data", "type": "block", "sync_mode": "git"}]


def test_retention():
    """retention goes on the wire for create and open only when given, set_retention PATCHes it (None too), and it reads back."""
    seen = []

    def h(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content or b"{}")
        seen.append((req.method, req.url.path, body))
        return httpx.Response(201, json={**VOL, "retention": body.get("retention")})

    forever = {"mode": "never_expire", "max_stored_bytes": 2 * 1024 ** 3}
    window = {"mode": "window", "days": 30, "keep_last": 200}
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert dn.volumes.create("data", retention=forever).retention == forever
    assert dn.volumes.create("data").retention is None
    assert dn.volumes.open("cfg", retention=window).retention == window
    dn.volumes.open("cfg")
    assert dn.volumes.set_retention("cfg", None).retention is None
    dn.volumes.set_retention("cfg", {"mode": "never_expire"})

    async def run():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as an:
            assert (await an.volumes.create("data", retention=window)).retention == window
            await an.volumes.open("cfg", retention=forever)
            assert (await an.volumes.set_retention("cfg", None)).retention is None
    asyncio.run(run())
    assert seen == [
        ("POST", "/v1/volumes", {"name": "data", "retention": forever}),
        ("POST", "/v1/volumes", {"name": "data"}),
        ("PUT", "/v1/volumes/cfg", {"retention": window}),
        ("PUT", "/v1/volumes/cfg", {}),
        ("PATCH", "/v1/volumes/cfg", {"retention": None}),
        ("PATCH", "/v1/volumes/cfg", {"retention": {"mode": "never_expire"}}),
        ("POST", "/v1/volumes", {"name": "data", "retention": window}),
        ("PUT", "/v1/volumes/cfg", {"retention": forever}),
        ("PATCH", "/v1/volumes/cfg", {"retention": None}),
    ]


def test_redact():
    """redact sends the commits, the reason and only the flags given; redaction reads one back; a refusal raises with its body."""
    seen = []
    rec = {"id": "vrd_1", "state": "done", "commits": ["vc_2"], "removed_paths": [{"commit_id": "vc_2", "paths": ["secret.env"]}]}

    def h(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body))
        if req.url.path == "/v1/volumes/data":
            return httpx.Response(200, json=VOL)
        if body and body["commits"] == ["vc_live"]:
            return httpx.Response(409, json={"code": "content_still_live", "error": "kept", "holders": [{"commit_id": "vc_3", "paths": ["secret.env"]}]})
        return httpx.Response(200, json={**rec, "dry_run": bool(body and body.get("dry_run"))})

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    vol = dn.volumes.get("data")
    assert vol.redact(["vc_2"], reason="r", dry_run=True)["dry_run"] is True
    assert vol.redact(["vc_2"], reason="r", confirm_data_loss=True)["removed_paths"] == rec["removed_paths"]
    assert vol.redaction("vrd_1")["id"] == "vrd_1"
    with pytest.raises(ConflictError) as e:
        vol.redact(["vc_live"], reason="r", confirm_data_loss=True)
    assert e.value.code == "content_still_live"
    assert e.value.body["holders"] == [{"commit_id": "vc_3", "paths": ["secret.env"]}]

    async def run():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as an:
            av = await an.volumes.get("data")
            assert (await av.redact(["vc_2"], reason="r", confirm_data_loss=True))["state"] == "done"
            assert (await av.redaction("vrd_1"))["id"] == "vrd_1"
    asyncio.run(run())
    calls = [s for s in seen if s[1] != "/v1/volumes/data"]
    assert calls == [
        ("POST", f"/v1/volumes/{VOL['id']}/redactions", {"commits": ["vc_2"], "reason": "r", "dry_run": True}),
        ("POST", f"/v1/volumes/{VOL['id']}/redactions", {"commits": ["vc_2"], "reason": "r", "confirm_data_loss": True}),
        ("GET", f"/v1/volumes/{VOL['id']}/redactions/vrd_1", None),
        ("POST", f"/v1/volumes/{VOL['id']}/redactions", {"commits": ["vc_live"], "reason": "r", "confirm_data_loss": True}),
        ("POST", f"/v1/volumes/{VOL['id']}/redactions", {"commits": ["vc_2"], "reason": "r", "confirm_data_loss": True}),
        ("GET", f"/v1/volumes/{VOL['id']}/redactions/vrd_1", None),
    ]


def test_open_type():
    """open sends type in the PUT body as create does, only when given; sync and async alike."""
    seen = []

    def h(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content or b"{}")
        seen.append((req.method, req.url.path, body))
        return httpx.Response(201, json={**VOL, **({"type": body["type"]} if "type" in body else {})})

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    assert dn.volumes.open("data").type == "block"
    assert dn.volumes.open("data", type="block").type == "block"
    assert dn.volumes.open("data", type="sharedfs").type == "sharedfs"
    dn.volumes.open("data", type="block", sync_mode="git")

    async def run():
        adn = AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
        return await adn.volumes.open("data", type="block")
    assert asyncio.run(run()).type == "block"
    assert {(m, p) for m, p, _ in seen} == {("PUT", "/v1/volumes/data")}
    assert [b for _, _, b in seen] == [{}, {"type": "block"}, {"type": "sharedfs"}, {"type": "block", "sync_mode": "git"}, {"type": "block"}]


def test_convert():
    """convert sends to (shared or block) and dry_run only when asked; conversion reads the run and the type now; a refusal raises with its code."""
    seen = []
    run = {"id": "vcr_1", "volume_id": VOL["id"], "to": "shared", "state": "running", "result": None}

    def h(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body))
        if req.url.path == "/v1/volumes/data":
            return httpx.Response(200, json=VOL)
        if req.method == "GET":
            return httpx.Response(200, json={**run, "state": "done", "result": "converted", "type": "sharedfs"})
        if body and body.get("dry_run"):
            return httpx.Response(200, json={"dry_run": True, "volume_id": VOL["id"], "to": "shared", "eligible": True})
        if body and body.get("to") == "shared" and len([s for s in seen if s[0] == "POST"]) > 2:
            return httpx.Response(409, json={"code": "not_drive_mode", "error": "git"})
        return httpx.Response(202, json={**run, "to": body["to"]})

    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(h))
    vol = dn.volumes.get("data")
    assert vol.convert("shared", dry_run=True)["eligible"] is True
    assert vol.convert("shared")["state"] == "running"
    done = vol.conversion()
    assert (done["state"], done["result"], done["type"]) == ("done", "converted", "sharedfs")
    with pytest.raises(ConflictError) as e:
        vol.convert("shared")
    assert e.value.code == "not_drive_mode"
    assert vol.convert("block")["to"] == "block"

    async def arun():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(h)) as an:
            av = await an.volumes.get("data")
            assert (await av.conversion())["result"] == "converted"
    asyncio.run(arun())
    calls = [s for s in seen if s[1] != "/v1/volumes/data"]
    base = f"/v1/volumes/{VOL['id']}/convert"
    assert calls == [
        ("POST", base, {"to": "shared", "dry_run": True}),
        ("POST", base, {"to": "shared"}),
        ("GET", base, None),
        ("POST", base, {"to": "shared"}),
        ("POST", base, {"to": "block"}),
        ("GET", base, None),
    ]
