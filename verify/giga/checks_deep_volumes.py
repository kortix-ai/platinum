"""Volumes, deep (docs/volumes.md): all 32 /v1/volumes operations and the 6 sandbox-mount ones.
CRUD + open-or-create + rename + temporary + the per-org count quota; the files API on binary,
unicode, empty and 100 MiB data (single PUT, ranges, ETag If-Match, copy/move/delete rules, path
traversal refused, the 64 MiB single-write cap, the block upload protocol with dedupe and cancel);
history, tags, restore and fork by commit and tag; mounts at create and by attach, read/write vs
read-only from two sandboxes, commit/pull/publish/wait, volume_busy while mounted, data surviving
stop->start and the sandbox's deletion, sub-path mounts, and two writers merging.

The org may hold only a few volumes (free tier: 3), so the checks here run one at a time (the
gutil.VOLUME_LOCK every volume-making check shares) and delete what they make; names are unique
per run, and giga volumes a killed run left behind (older than 2 h) are swept first.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import json
import os
import re
import shlex
import threading
import time
import uuid

import gutil as g
from checks_deep_template import NOPE_SBX, err_ok, raise_bad, rq, shared_template
from core import Fail, Skip, check, clock

_VOL = g.VOLUME_LOCK  # shared with isolation.account_resources_cross_org: one org-wide quota
MIB = 1024 * 1024


class Vols:
    """Volumes this check made; deleted after the check's sandboxes, whatever happened."""

    def __init__(self, ctx):
        self.ctx, self.names = ctx, []
        g.sweep_stale_volumes(ctx)  # made under _VOL: a leaked giga volume must not eat the quota

    def make(self, tag, type="block", **body):
        """A volume of `type`: "block" unless a check asks otherwise. Every check here but the shared-volume
        one tests block semantics (commits, history, fork, exclusive, the upload protocol, vold and node
        share), and a create without a type makes a shared volume wherever a host serves them.
        type=None leaves the type to the API's default."""
        name = f"giga-{tag}-{uuid.uuid4().hex[:8]}"
        code, b, _ = self.ctx.req("POST", "/v1/volumes", {"name": name, **({"type": type} if type else {}), **body})
        if code == 404:
            raise Skip(f"volumes are not enabled for this org on {self.ctx.t.name}")
        if code != 201 or not isinstance(b, dict) or b.get("name") != name:
            raise Fail(f"create volume {name} -> {code}: {str(b)[:160]}")
        self.names.append(b.get("id") or name)
        return name, b

    def cleanup(self):
        with self.ctx.cleanup_phase():
            for sid in list(self.ctx.sandboxes):
                self.ctx.delete(sid)
        for v in self.names:
            with self.ctx.cleanup_phase(timeout=150):
                end = time.time() + 120
                while time.time() < end:  # a deleted sandbox's mounts end a moment after it does
                    code, _, _ = self.ctx.req("DELETE", f"/v1/volumes/{v}?missing_ok=true", timeout=30)
                    if code in (204, 404):
                        break
                    time.sleep(3)
                else:
                    self.ctx.note(f"volume {v} could not be deleted (left behind)")


def put(ctx, v, path, data, if_match=None, **q):
    qs = "".join(f"&{k}={g.q(str(x))}" for k, x in q.items())
    hdr = {"Content-Type": "application/octet-stream", **({"If-Match": if_match} if if_match else {})}
    code, body, h = rq(ctx, "PUT", f"/v1/volumes/{v}/files/content?path={g.q(path)}{qs}", data=data, headers=hdr, timeout=180)
    return code, g.jbody(body), h


def get(ctx, v, path, at=None, rng=None):
    code, body, h = rq(ctx, "GET", f"/v1/volumes/{v}/files/content?path={g.q(path)}" + (f"&at={g.q(at)}" if at else ""),
                       headers={"Range": rng} if rng else None, timeout=180)
    return code, body, h


def must_put(ctx, v, path, data):
    code, b, h = put(ctx, v, path, data)
    if code != 201 or not isinstance(b, dict) or not b.get("commit_id"):
        raise Fail(f"PUT {path} -> {code}: {str(b)[:160]}")
    return b


def sha(b):
    return hashlib.sha256(b).hexdigest()


def gsha(ctx, sid, path):
    out, rc, _ = ctx.exec(sid, f"sha256sum '{path}' | cut -d' ' -f1", check_rc=False)
    return out.strip() if rc == 0 else None


def mount_of(ctx, sid, mount_path):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/volumes")
    for m in (b or {}).get("mounts") or []:
        if m.get("mount_path") == mount_path:
            return m
    return None


def wait_mounted(ctx, sid, mid, timeout=90):
    def ok():
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/volumes/{mid}")
        st = (b or {}).get("state")
        if st in ("failed", "lost"):
            raise Fail(f"mount {mid} on {sid} ended {st}")
        return st == "mounted"
    g.until(ok, timeout, 1, f"mount {mid} mounted")


def attach(ctx, sid, vol, mount_path, **kw):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/_", {"volume": vol, "mount_path": mount_path, **kw}, timeout=90)
    if code not in (201, 202) or not (b or {}).get("id"):
        raise Fail(f"attach {vol} at {mount_path} -> {code}: {str(b)[:160]}")
    if b.get("mount_path") != mount_path or bool(b.get("read_only")) != bool(kw.get("read_only")):
        raise Fail(f"attach answer: {str(b)[:200]}")
    wait_mounted(ctx, sid, b["id"])
    ctx.time("attach_to_mounted", (clock() - t0) * 1000)
    return b["id"]


def sandbox_commit(ctx, sid, mid):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/{mid}/commit", {}, timeout=90)
    if code != 200 or not (b or {}).get("commit_id") or "overwritten" not in (b or {}):
        raise Fail(f"commit mount {mid} -> {code}: {str(b)[:160]}")
    ctx.time("mount_commit", (clock() - t0) * 1000)
    return b


def pull(ctx, sid, mid):
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/{mid}/pull", {}, timeout=90)
    if code != 200 or not (b or {}).get("mounted_commit_id"):
        raise Fail(f"pull mount {mid} -> {code}: {str(b)[:160]}")
    return b


# ---- no sandbox -------------------------------------------------------------------------------

@check("volume.deep.crud_contract_quota_errors", "volume", needs=("fleet",))
def crud(ctx):
    """limits contract; create (201 contract) / case-insensitive duplicate 409 volume_exists / open
    existing 200 same id / open new 201 / get by name and id / list + paging / rename (old name
    404) / rename onto a taken name 409 / bad names 400 / temporary volumes hidden from the list,
    heartbeat 204 / the org's volume-count quota 403 quota_exceeded(volumes) / unknown 404s /
    delete 204, again 404, missing_ok 204."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _crud(ctx, vols)
        finally:
            vols.cleanup()


def _crud(ctx, vols):
    bad = []
    code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
    if code == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    for k in ("max_volumes", "max_bytes_per_volume", "commits_per_minute", "max_mounts_per_sandbox", "used_volumes"):
        if k not in (lim or {}) or not (lim[k] is None or isinstance(lim[k], int)):
            bad.append(f"limits.{k}={str((lim or {}).get(k))[:40]}")
    # The org's stored bytes (an upper bound from its growth snapshot once one
    # is read, vol/service.ts orgStoredBound): always a non-negative integer, asked twice (the
    # second ask is the one a snapshot can answer).
    for _ in range(2):
        code, lim2, _ = ctx.req("GET", "/v1/volumes/limits")
        used = (lim2 or {}).get("used_stored_bytes")
        if code != 200 or not isinstance(used, int) or isinstance(used, bool) or used < 0:
            bad.append(f"limits.used_stored_bytes={str(used)[:40]} (HTTP {code})")
            break
    n1, v1 = vols.make("crud")
    for k, typ in (("id", str), ("name", str), ("temporary", bool), ("live_mounts", int), ("created_at", str), ("size_limit_bytes", int)):
        if not isinstance(v1.get(k), typ):
            bad.append(f"create answer {k}={v1.get(k)!r}")
    if v1.get("kind") != "volume" or v1.get("temporary") is not False:
        bad.append(f"create answer kind/temporary: {v1.get('kind')}/{v1.get('temporary')}")
    code, b, _ = ctx.req("POST", "/v1/volumes", {"name": n1.upper()}, retry_503=False)
    err_ok(bad, "create a name that differs only in case", code, b, {409}, {"volume_exists"})
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{n1}", {})
    if code != 200 or (b or {}).get("id") != v1["id"]:
        bad.append(f"open an existing volume -> {code} {str(b)[:100]}")
    n2 = f"giga-open-{uuid.uuid4().hex[:8]}"
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{n2}", {})
    if code == 201:
        vols.names.append(b.get("id") or n2)
    else:
        bad.append(f"open-or-create a new name -> {code} {str(b)[:100]}")
    for ref in (n1, v1["id"]):
        code, b, _ = ctx.req("GET", f"/v1/volumes/{ref}")
        if code != 200 or (b or {}).get("id") != v1["id"]:
            bad.append(f"GET /v1/volumes/{ref} -> {code}")
    code, page, _ = ctx.req("GET", "/v1/volumes?limit=1")
    if code != 200 or len((page or {}).get("volumes") or []) != 1 or not (page or {}).get("next_cursor"):
        bad.append(f"list limit=1 paging: {code} {str(page)[:120]}")
    code, page, _ = ctx.req("GET", "/v1/volumes?limit=200")
    names = {x.get("name") for x in (page or {}).get("volumes") or []}
    if not {n1, n2} <= names:
        bad.append(f"list lacks {sorted({n1, n2} - names)}")
    n3 = f"giga-renamed-{uuid.uuid4().hex[:8]}"
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{n2}", {"name": n3})
    if code != 200 or (b or {}).get("name") != n3:
        bad.append(f"rename -> {code} {str(b)[:100]}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{n2}", retry_503=False)
    err_ok(bad, "GET by the old name after a rename", code, b, {404}, {"volume_not_found"})
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{n3}", {"name": n1}, retry_503=False)
    err_ok(bad, "rename onto a taken name", code, b, {409})
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{n3}", {}, retry_503=False)
    err_ok(bad, "PATCH with nothing to change", code, b, {400})
    for nm in ("vol_x", "tmp-x", "limits", "a b", "-lead", "x" * 70):
        code, b, _ = ctx.req("POST", "/v1/volumes", {"name": nm}, retry_503=False)
        err_ok(bad, f"create name {nm[:12]!r}", code, b, {400}, {"bad_request"})
        if code == 201:
            vols.names.append((b or {}).get("id") or nm)
    code, t, _ = ctx.req("POST", "/v1/volumes", {"temporary": True})
    if code != 201 or (t or {}).get("temporary") is not True:
        bad.append(f"create a temporary volume -> {code} {str(t)[:100]}")
    else:
        vols.names.append(t["id"])
        code, page, _ = ctx.req("GET", "/v1/volumes?limit=200")
        if any(x.get("id") == t["id"] for x in (page or {}).get("volumes") or []):
            bad.append("a temporary volume is listed without include_temporary")
        code, page, _ = ctx.req("GET", "/v1/volumes?limit=200&include_temporary=true")
        if not any(x.get("id") == t["id"] for x in (page or {}).get("volumes") or []):
            bad.append("include_temporary=true does not list the temporary volume")
        code, b, _ = ctx.req("POST", f"/v1/volumes/{t['id']}/heartbeat", {})
        if code != 204:
            bad.append(f"heartbeat -> {code}")
        code, _, _ = ctx.req("DELETE", f"/v1/volumes/{t['id']}")
        if code != 204:
            bad.append(f"DELETE temporary -> {code}")
    code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
    mx, used = (lim or {}).get("max_volumes"), (lim or {}).get("used_volumes")
    if isinstance(mx, int) and isinstance(used, int) and mx - used <= 3:
        for _ in range(mx - used):
            vols.make("quota")
        code, b, _ = ctx.req("POST", "/v1/volumes", {"name": f"giga-over-{uuid.uuid4().hex[:8]}"}, retry_503=False)
        err_ok(bad, f"create past max_volumes={mx}", code, b, {403}, {"quota_exceeded"})
        if code == 201:
            vols.names.append((b or {}).get("id"))
        elif (b or {}).get("limit") != "volumes":
            bad.append(f"quota_exceeded names limit={(b or {}).get('limit')!r}, not 'volumes'")
    else:
        ctx.note(f"volume-count quota not exercised (max {mx}, used {used})")
    nope = f"giga-nope-{uuid.uuid4().hex[:8]}"
    for m, p, body in [("GET", "", None), ("PATCH", "", {"name": "giga-x"}), ("DELETE", "", None), ("GET", "/commits", None),
                       ("GET", "/tags", None), ("GET", "/files?path=/", None), ("GET", "/mounts", None), ("POST", "/heartbeat", {}),
                       ("POST", "/fork", {"name": "giga-nope-fork"}), ("POST", "/restore", {"to": "head"})]:
        code, b, _ = ctx.req(m, f"/v1/volumes/{nope}{p}", body, retry_503=False)
        err_ok(bad, f"{m} <unknown volume>{p}", code, b, {404}, {"volume_not_found"})
    code, _, _ = ctx.req("DELETE", f"/v1/volumes/{nope}?missing_ok=true")
    if code != 204:
        bad.append(f"DELETE unknown with missing_ok -> {code}")
    code, _, _ = ctx.req("DELETE", f"/v1/volumes/{n1}")
    if code != 204:
        bad.append(f"DELETE -> {code}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{n1}", retry_503=False)
    err_ok(bad, "GET a deleted volume", code, b, {404}, {"volume_not_found"})
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{n1}", retry_503=False)
    err_ok(bad, "DELETE twice", code, b, {404}, {"volume_not_found"})
    raise_bad(bad)


@check("volume.deep.create_refused_leaves_nothing", "volume", needs=("fleet",))
def create_refused_leaves_nothing(ctx):
    """A refused create leaves no volume behind. Always: a create onto a name the org already uses
    is refused 409 volume_exists, alone and ten at once, and used_volumes does not move. When the
    org is within 3 volumes of its limit, also: a create past max_volumes is refused 403
    quota_exceeded (limit volumes), alone and ten at once, with no volume left behind. Metric
    quota_path_exercised says whether the quota half ran (1) or the org was too far from its limit
    (0); the check never skips on it. Times a create that lands and each refusal."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _create_refused(ctx, vols)
        finally:
            vols.cleanup()


def _create_refused(ctx, vols):
    bad = []

    def limits():
        code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
        if code != 200:
            raise Fail(f"GET /v1/volumes/limits -> {code}: {str(lim)[:120]}")
        return (lim or {}).get("max_volumes"), (lim or {}).get("used_volumes")

    def create(name):
        t = clock()
        c, body, _ = ctx.req("POST", "/v1/volumes", {"name": name}, retry_503=False)
        return c, body, (clock() - t) * 1000

    t0 = clock()
    taken, _ = vols.make("cr")
    ctx.time("volume_create_landed", (clock() - t0) * 1000)
    mx, used = limits()
    code, b, ms = create(taken)
    ctx.time("volume_create_refused_taken_name", ms)
    err_ok(bad, "create onto a taken name", code, b, {409}, {"volume_exists"})
    with cf.ThreadPoolExecutor(10) as ex:
        for code, b, ms in ex.map(create, [taken] * 10):
            ctx.time("volume_create_refused_taken_name_parallel", ms)
            err_ok(bad, "one of ten parallel creates onto a taken name", code, b, {409}, {"volume_exists"})
            if code == 201:
                vols.names.append((b or {}).get("id"))
    if limits()[1] != used:
        bad.append(f"used_volumes moved from {used} after creates onto a taken name were refused")

    if not (isinstance(mx, int) and isinstance(used, int)) or not 0 <= mx - used <= 3:
        ctx.metric("quota_path_exercised", 0)
        ctx.note(f"quota path not exercised: the org is not within 3 volumes of its limit (max {mx}, used {used})")
        raise_bad(bad)
        return
    ctx.metric("quota_path_exercised", 1)
    for _ in range(mx - used):
        vols.make("cr-fill")
    over = [f"giga-cr-over-{i}-{uuid.uuid4().hex[:6]}" for i in range(11)]
    code, b, ms = create(over[0])
    ctx.time("volume_create_refused_quota", ms)
    err_ok(bad, f"create past max_volumes={mx}", code, b, {403}, {"quota_exceeded"})
    if code == 403 and (b or {}).get("limit") != "volumes":
        bad.append(f"quota_exceeded names limit={(b or {}).get('limit')!r}, not 'volumes'")
    with cf.ThreadPoolExecutor(10) as ex:
        for code, b, ms in ex.map(create, over[1:]):
            ctx.time("volume_create_refused_quota_parallel", ms)
            err_ok(bad, "one of ten parallel creates past the limit", code, b, {403}, {"quota_exceeded"})
            if code == 201:
                vols.names.append((b or {}).get("id"))
    code, page, _ = ctx.req("GET", "/v1/volumes?limit=200")
    left = [x.get("name") for x in (page or {}).get("volumes") or [] if str(x.get("name", "")).startswith("giga-cr-over-")]
    if left:
        bad.append(f"refused creates left volumes behind: {left[:3]}")
    if limits()[1] != mx:
        bad.append(f"used_volumes is not {mx} after the refusals past the limit")
    raise_bad(bad)


@check("volume.deep.files_api_matrix", "volume", needs=("fleet",))
def files_api(ctx):
    """Files API with no sandbox: binary PUT (201 contract, ETag) and byte-exact GET, ranges (206,
    416), stat, unicode + spaces, empty file, overwrite=false 409 path_exists, If-Match 412, list
    recursive, copy/move (path_exists unless overwrite), directory_not_empty, path traversal and
    relative paths 400, the root and lost+found protected, reads at an older commit."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("files")
            _files(ctx, v)
        finally:
            vols.cleanup()


def _files(ctx, v):
    bad = []
    data = os.urandom(MIB)
    t0 = clock()
    code, w, h = put(ctx, v, "/data/bin.dat", data)
    ctx.time("put_1mib", (clock() - t0) * 1000)
    if code != 201 or (w or {}).get("path") != "/data/bin.dat" or (w or {}).get("size") != MIB or not (w or {}).get("commit_id"):
        raise Fail(f"PUT -> {code}: {str(w)[:200]}")
    etag = h.get("etag")
    code, body, h = get(ctx, v, "/data/bin.dat")
    if code != 200 or body != data:
        bad.append(f"GET content -> {code}, {len(body)} bytes, equal={body == data}")
    if not h.get("x-pt-commit"):
        bad.append("GET content has no X-Pt-Commit")
    code, body, h = get(ctx, v, "/data/bin.dat", rng="bytes=100-199")
    if code != 206 or body != data[100:200] or "100-199" not in (h.get("content-range") or ""):
        bad.append(f"range 100-199 -> {code} {len(body)} bytes range={h.get('content-range')}")
    code, body, _ = get(ctx, v, "/data/bin.dat", rng="bytes=5000000-5000010")
    err_ok(bad, "range past the end", code, body, {416}, {"range_not_satisfiable"})
    code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/data/bin.dat')}")
    if code != 200 or (st or {}).get("size") != MIB:
        bad.append(f"stat -> {code} {str(st)[:120]}")
    uni = "/dir with space/ünï 文件 ✓.txt"
    must_put(ctx, v, uni, "héllo wörld ✓\n".encode())
    code, body, _ = get(ctx, v, uni)
    if code != 200 or body != "héllo wörld ✓\n".encode():
        bad.append(f"unicode path roundtrip -> {code} {body[:40]!r}")
    must_put(ctx, v, "/empty", b"")
    code, body, _ = get(ctx, v, "/empty")
    if code != 200 or body != b"":
        bad.append(f"empty file -> {code} {len(body)} bytes")
    code, b, _ = put(ctx, v, "/data/bin.dat", b"x", overwrite="false")
    err_ok(bad, "PUT overwrite=false onto a file", code, b, {409}, {"path_exists"})
    code, b, _ = put(ctx, v, "/data/bin.dat", b"x", if_match='"not-the-version"')
    if code != 412:
        bad.append(f"If-Match with a stale version -> {code}")
    if etag:
        code, b, _ = put(ctx, v, "/data/bin.dat", data, if_match=etag)
        if code != 201:
            bad.append(f"If-Match with the current ETag -> {code}")
    code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/&recursive=true")
    paths = {e.get("path") for e in (ls or {}).get("entries") or []}
    if not {"/data/bin.dat", uni, "/empty"} <= paths:
        bad.append(f"recursive list lacks {sorted({'/data/bin.dat', uni, '/empty'} - paths)}")
    code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/data")
    if code != 200 or [e.get("path") for e in (ls or {}).get("entries") or []] != ["/data/bin.dat"]:
        bad.append(f"list /data -> {code} {str(ls)[:120]}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/copy", {"src": "/data/bin.dat", "dst": "/copy/bin.dat"})
    if code != 200 or get(ctx, v, "/copy/bin.dat")[1] != data:
        bad.append(f"copy -> {code} {str(b)[:100]}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/copy", {"src": "/data/bin.dat", "dst": "/copy/bin.dat"}, retry_503=False)
    err_ok(bad, "copy onto an existing file", code, b, {409}, {"path_exists"})
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/copy", {"src": "/empty", "dst": "/copy/bin.dat", "overwrite": True})
    if code != 200 or get(ctx, v, "/copy/bin.dat")[1] != b"":
        bad.append(f"copy overwrite:true -> {code}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/move", {"src": "/data/bin.dat", "dst": "/moved/bin.dat"})
    if code != 200 or get(ctx, v, "/moved/bin.dat")[1] != data:
        bad.append(f"move -> {code} {str(b)[:100]}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/data/bin.dat')}", retry_503=False)
    err_ok(bad, "stat a moved-away source", code, b, {404}, {"path_not_found"})
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/move", {"src": "/empty", "dst": "/moved/bin.dat"}, retry_503=False)
    err_ok(bad, "move onto an existing file", code, b, {409}, {"path_exists"})
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path={g.q('/moved')}", retry_503=False)
    err_ok(bad, "delete a non-empty dir without recursive", code, b, {409}, {"directory_not_empty"})
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path={g.q('/moved')}&recursive=true")
    if code != 200 or ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/moved/bin.dat')}", retry_503=False)[0] != 404:
        bad.append(f"recursive delete -> {code}")
    for p in ("/../../etc/passwd", "etc/passwd", "/a/../../x"):
        code, body, _ = get(ctx, v, p)
        err_ok(bad, f"GET {p!r}", code, body, {400}, {"bad_request"})
        code, b, _ = put(ctx, v, p, b"x")
        err_ok(bad, f"PUT {p!r}", code, b, {400}, {"bad_request"})
    code, body, _ = get(ctx, v, "/dir with space")
    err_ok(bad, "GET content of a directory", code, body, {409}, {"not_a_file"})
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path={g.q('/empty')}", retry_503=False)
    err_ok(bad, "list a file as a directory", code, b, {409}, {"not_a_directory"})
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path=/&recursive=true", retry_503=False)
    err_ok(bad, "delete the volume root", code, b, {400})
    code, body, _ = get(ctx, v, "/lost+found")
    err_ok(bad, "read /lost+found", code, body, {404}, {"path_not_found"})
    c1 = must_put(ctx, v, "/hist.txt", b"version-1")["commit_id"]
    must_put(ctx, v, "/hist.txt", b"version-2")
    if get(ctx, v, "/hist.txt", at=c1)[1] != b"version-1" or get(ctx, v, "/hist.txt")[1] != b"version-2":
        bad.append("reads at=<older commit> vs head do not return each version")
    raise_bad(bad)


@check("volume.deep.listing_carries_mode_owner", "volume", needs=("fleet",))
def listing_mode_owner(ctx):
    """A recursive listing carries each entry's permission bits and owner, so a mount from outside
    a sandbox (clients/ptfs, docs/internal/shared-volumes.md B1) shows an executable as 0755 and a
    plain file as 0644 with no stat per file; the stat of the same file agrees."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("listmode")
            bad = []
            for path, mode in (("/bin/run.sh", "755"), ("/notes.txt", "644"), ("/secret.key", "600")):
                code, b, _ = put(ctx, v, path, b"#!/bin/sh\necho ok\n", mode=mode)
                if code != 201:
                    raise Fail(f"PUT {path} mode={mode} -> {code}: {str(b)[:160]}")
            code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/&recursive=true")
            if code != 200 or not isinstance(b, dict):
                raise Fail(f"list -> {code}: {str(b)[:160]}")
            by = {e.get("path"): e for e in b.get("entries") or []}
            for path, want in (("/bin/run.sh", 0o755), ("/notes.txt", 0o644), ("/secret.key", 0o600), ("/bin", 0o755)):
                e = by.get(path)
                if e is None:
                    bad.append(f"{path} missing from the listing")
                elif e.get("mode") != want or not isinstance(e.get("uid"), int) or not isinstance(e.get("gid"), int):
                    bad.append(f"{path}: listing mode={e.get('mode')!r} uid={e.get('uid')!r} gid={e.get('gid')!r}, want mode {want:o}")
            code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/bin/run.sh')}")
            if code != 200 or (st or {}).get("mode") != (by.get("/bin/run.sh") or {}).get("mode"):
                bad.append(f"stat /bin/run.sh mode={(st or {}).get('mode')!r} differs from the listing")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.durability_fsync_setting", "volume", needs=("fleet",))
def durability_setting(ctx):
    """A volume says what an acknowledged fsync survives: `async` by default, `fsync` after a PATCH
    (docs/internal/shared-volumes.md milestone A), read back on GET and in the list; any other value
    is a 400 that changes nothing."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("durab")
            bad = []
            if made.get("durability") != "async":
                bad.append(f"a new volume says durability={made.get('durability')!r}, want 'async'")
            code, b, _ = ctx.req("PATCH", f"/v1/volumes/{v}", {"durability": "fsync"})
            if code != 200 or (b or {}).get("durability") != "fsync":
                bad.append(f"PATCH durability=fsync -> {code}: {str(b)[:160]}")
            code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
            if code != 200 or (b or {}).get("durability") != "fsync":
                bad.append(f"GET after the PATCH says {(b or {}).get('durability')!r}")
            code, b, _ = ctx.req("PATCH", f"/v1/volumes/{v}", {"durability": "sometimes"}, retry_503=False)
            err_ok(bad, "PATCH durability=sometimes", code, b, {400}, {"bad_request"})
            if ctx.req("GET", f"/v1/volumes/{v}")[1].get("durability") != "fsync":
                bad.append("a refused PATCH changed the durability")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.node_share_open_beside_a_closing_replica", "volume", kind="correctness", cost="heavy")
def node_share_open_beside_a_closing_replica(ctx):
    """A node-shared volume's last box goes with 256 MiB uncommitted, so its host closes the
    replica with a long final commit upload. Boxes created at that moment, each sharing another
    volume at node level, run and read their volume without waiting for that upload: a host opens
    and closes the replicas of different volumes side by side (vold replica.go lockVolume), and only
    an open of the closing volume itself waits for it."""
    _, tpl = shared_template(ctx)
    n = 3
    with _VOL:
        vols = Vols(ctx)
        try:
            slow, _ = vols.make("closing")
            others = []
            for i in range(n):
                v, _ = vols.make(f"beside{i}")
                must_put(ctx, v, "/seed.txt", f"seed {i}".encode())
                others.append(v)
            x, _ = ctx.create(template=tpl, volumes={"/data": {"volume": slow, "share": "node"}})
            ctx.wait_state(x, {"running"}, timeout=180)
            ctx.exec(x, "dd if=/dev/urandom of=/data/big bs=1M count=256 status=none && sync", timeout_ms=180000)
            if ctx.delete(x) not in (200, 202, 204, 404):
                raise Fail("delete of the box holding the closing replica did not answer")
            t0 = clock()

            def one(i):
                sid, _ = ctx.create(template=tpl, volumes={"/data": {"volume": others[i], "share": "node"}})
                ctx.wait_state(sid, {"running"}, timeout=180)
                out, _, _ = ctx.exec(sid, "cat /data/seed.txt")
                if out.strip() != f"seed {i}":
                    raise Fail(f"box {sid} reads {out.strip()!r} from its node-shared volume")
                return clock() - t0

            with cf.ThreadPoolExecutor(n) as ex:
                took = list(ex.map(one, range(n)))
            for s in took:
                ctx.time("open_beside_closing_replica", s * 1000)
            worst = max(took)
            ctx.metric("open_beside_closing_replica_max_s", round(worst, 1))
            if worst > 90:
                raise Fail(f"a box sharing another volume took {worst:.1f} s to run beside the closing replica")
        finally:
            vols.cleanup()


@check("volume.deep.single_write_cap_413", "volume", needs=("fleet",))
def single_write_cap(ctx):
    """A single files-API write of 64 MiB + 1 is refused with 413 payload_too_large, as a plain
    client that sends its whole body sees it (Python urllib), and exactly 64 MiB is accepted."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("cap")
            big = os.urandom(64 * MIB + 1)
            code, b, _ = put(ctx, v, "/too-big.bin", big)
            bad = []
            err_ok(bad, "single write of 64 MiB + 1", code, b, {413}, {"payload_too_large"})
            t0 = clock()
            code, b, _ = put(ctx, v, "/max.bin", big[:64 * MIB])
            ctx.time("put_64mib", (clock() - t0) * 1000)
            if code != 201 or (b or {}).get("size") != 64 * MIB:
                bad.append(f"a write of exactly 64 MiB -> {code} {str(b)[:120]}")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.upload_protocol_100mib", "volume", cost="heavy", needs=("fleet",))
def upload_100(ctx):
    """Block upload of a 100 MiB file: plan (every block missing), list in-progress uploads, PUT the
    blocks (MB/s), commit, download (MB/s) byte-exact; a second plan of the same bytes is fully
    deduped; a cancelled upload cannot be committed (a second cancel is idempotent or 404); bad block names, oversize
    blocks, wrong block counts and empty plans are 4xx."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("upload")
            _upload(ctx, v)
        finally:
            vols.cleanup()


def _upload(ctx, v):
    bad = []
    data = os.urandom(100 * MIB)
    blocks = [sha(data[i:i + MIB]) for i in range(0, len(data), MIB)]
    plan = {"files": [{"path": "/big/blob.bin", "size": len(data), "blocks": blocks, "mode": 0o640}], "dirs": ["/big/emptydir"]}
    code, p, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", plan, timeout=120)
    up = (p or {}).get("upload_id")
    if code != 200 or not up or not isinstance((p or {}).get("missing"), list):
        raise Fail(f"upload plan -> {code}: {str(p)[:200]}")
    if set(p["missing"]) != set(blocks):
        bad.append(f"a fresh plan names {len(p['missing'])} missing blocks, not {len(set(blocks))}")
    code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files/upload")
    if code != 200 or up not in json.dumps(ls):
        bad.append(f"in-progress uploads list lacks {up}: {code}")
    by_sha = {sha(data[i:i + MIB]): data[i:i + MIB] for i in range(0, len(data), MIB)}

    def send(s):
        for _ in range(3):
            code, body, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{up}/blocks/{s}", data=by_sha[s],
                               headers={"Content-Type": "application/octet-stream"}, timeout=120)
            if code == 204:
                return None
            if code not in (0, 429, 502, 503):
                break
            time.sleep(2)
        return f"{s[:8]}: {code} {body[:80]!r}"
    t0 = clock()
    with cf.ThreadPoolExecutor(8) as ex:
        errs = [e for e in ex.map(send, p["missing"]) if e]
    up_s = clock() - t0
    if errs:
        raise Fail(f"{len(errs)} block PUTs failed: {errs[:3]}")
    ctx.time("upload_100mib_blocks", up_s * 1000)
    ctx.metric("upload_MBps", round(len(p["missing"]) / max(up_s, 1e-3), 1))  # 1 MiB blocks
    code, c, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{up}/commit", {}, timeout=180)
    if code != 200 or not (c or {}).get("commit_id"):
        raise Fail(f"upload commit -> {code}: {str(c)[:200]}")
    t0 = clock()
    code, body, _ = get(ctx, v, "/big/blob.bin")
    dn_s = clock() - t0
    ctx.time("download_100mib", dn_s * 1000)
    ctx.metric("download_MBps", round(len(body) / MIB / max(dn_s, 1e-3), 1))
    if code != 200 or sha(body) != sha(data):
        raise Fail(f"downloaded {len(body)} bytes, sha match={sha(body) == sha(data)} (HTTP {code})")
    code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/big/emptydir')}")
    if code != 200:
        bad.append(f"the plan's directory is missing: {code}")
    plan2 = {"files": [{"path": "/big/copy.bin", "size": len(data), "blocks": blocks}]}
    code, p2, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", plan2, timeout=120)
    if code != 200 or (p2 or {}).get("missing") != []:
        bad.append(f"re-planning stored bytes is not deduped: {code} missing={len((p2 or {}).get('missing') or [])}")
    else:
        code, c, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{p2['upload_id']}/commit", {}, timeout=180)
        rc, got, _ = get(ctx, v, "/big/copy.bin") if code == 200 else (None, b"", None)
        if code != 200 or sha(got or b"") != sha(data):
            bad.append(f"deduped commit -> {code} {str(c)[:120]}; /big/copy.bin reads HTTP {rc}, {len(got or b'')} bytes, "
                       f"sha match={sha(got or b'') == sha(data)}")
    one = os.urandom(1000)
    code, p3, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", {"files": [{"path": "/c.bin", "size": 1000, "blocks": [sha(one)]}]})
    u3 = (p3 or {}).get("upload_id")
    if code == 200 and u3:
        code, b, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{u3}/blocks/{'A' * 64}", data=one, headers={"Content-Type": "application/octet-stream"})
        err_ok(bad, "a block named by a non-lowercase sha", code, b, {400})
        code, b, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{u3}/blocks/{sha(one)}", data=os.urandom(MIB + 1), headers={"Content-Type": "application/octet-stream"})
        err_ok(bad, "a block over 1 MiB", code, b, {413}, {"payload_too_large"})
        code, b, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{u3}/blocks/{sha(one)}", data=b"not the bytes", headers={"Content-Type": "application/octet-stream"})
        err_ok(bad, "a block whose bytes do not hash to its name", code, b, {400, 409, 422})
        code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files/upload/{u3}")
        if code != 200 or (b or {}).get("cancelled") is not True:
            bad.append(f"cancel upload -> {code} {str(b)[:100]}")
        code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files/upload/{u3}", retry_503=False)
        if code not in (200, 404) or (code == 200 and (b or {}).get("cancelled") is not True):  # idempotent or gone
            bad.append(f"cancel an upload twice -> {code} {str(b)[:100]}")
        code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{u3}/commit", {}, retry_503=False)
        err_ok(bad, "commit a cancelled upload", code, b, {404, 409, 410})
    else:
        bad.append(f"small plan -> {code} {str(p3)[:100]}")
    for body, what in [({"files": [{"path": "/x", "size": 3 * MIB, "blocks": [sha(b'')]}]}, "wrong block count"),
                       ({"files": []}, "an empty plan"), ({"files": [{"path": "/", "size": 0, "blocks": []}]}, "the root as a file")]:
        code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", body, retry_503=False)
        err_ok(bad, f"plan with {what}", code, b, {400}, {"bad_request"})
    raise_bad(bad)


@check("volume.deep.history_tags_restore_fork", "volume", needs=("fleet",))
def history(ctx):
    """commits (newest first, contract), commit by id / head / unknown 404 commit_not_found, reads
    at a commit and at a tag, tag create / move / list / delete (400 bad name, 404 twice), restore
    to a commit adds a new commit and keeps history, fork at a commit is independent both ways,
    conflicts paging contract, publish (no mounts) and wait contracts."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("hist")
            _history(ctx, vols, v)
        finally:
            vols.cleanup()


def _history(ctx, vols, v):
    bad = []
    c1 = must_put(ctx, v, "/h.txt", b"v1")["commit_id"]
    c2 = must_put(ctx, v, "/h.txt", b"v2")["commit_id"]
    code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=20")
    ids = [c.get("id") for c in (hist or {}).get("commits") or []]
    if code != 200 or c1 not in ids or c2 not in ids or ids.index(c2) > ids.index(c1):
        bad.append(f"history not newest-first with both commits: {code} {ids[:5]}")
    for c in ((hist or {}).get("commits") or [])[:1]:
        miss = [k for k in ("id", "volume_id", "created_at", "on_head", "stats", "tags") if k not in c]
        if miss:
            bad.append(f"commit contract lacks {miss}")
    code, c, _ = ctx.req("GET", f"/v1/volumes/{v}/commits/{c1}")
    if code != 200 or (c or {}).get("id") != c1 or "overwritten" not in (c or {}):
        bad.append(f"GET commit -> {code} {str(c)[:100]}")
    code, hd, _ = ctx.req("GET", f"/v1/volumes/{v}/commits/head")
    if code != 200 or (hd or {}).get("id") != ctx.req("GET", f"/v1/volumes/{v}")[1].get("head_commit_id"):
        bad.append(f"GET commits/head is not the volume's head: {code}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/commits/nope-ref", retry_503=False)
    err_ok(bad, "GET an unknown commit", code, b, {404}, {"commit_not_found"})
    if get(ctx, v, "/h.txt", at=c1)[1] != b"v1":
        bad.append("read at=c1 is not v1")
    code, t, _ = ctx.req("PUT", f"/v1/volumes/{v}/tags/rel-1", {"commit": c1})
    if code != 200 or (t or {}).get("commit_id") != c1:
        bad.append(f"PUT tag -> {code} {str(t)[:100]}")
    code, tl, _ = ctx.req("GET", f"/v1/volumes/{v}/tags")
    if code != 200 or not any(x.get("name") == "rel-1" for x in (tl or {}).get("tags") or []):
        bad.append(f"tags list lacks rel-1: {code}")
    if get(ctx, v, "/h.txt", at="rel-1")[1] != b"v1":
        bad.append("read at=<tag> is not the tagged version")
    code, t, _ = ctx.req("PUT", f"/v1/volumes/{v}/tags/rel-1", {"commit": c2})
    if code != 200 or get(ctx, v, "/h.txt", at="rel-1")[1] != b"v2":
        bad.append(f"moving a tag -> {code}")
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{v}/tags/{g.q('bad tag!')}", {}, retry_503=False)
    err_ok(bad, "PUT a tag with a bad name", code, b, {400}, {"bad_request"})
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{v}/tags/rel-x", {"commit": "nope-ref"}, retry_503=False)
    err_ok(bad, "tag an unknown commit", code, b, {404}, {"commit_not_found"})
    code, _, _ = ctx.req("DELETE", f"/v1/volumes/{v}/tags/rel-1")
    if code != 204:
        bad.append(f"DELETE tag -> {code}")
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/tags/rel-1", retry_503=False)
    err_ok(bad, "DELETE a tag twice", code, b, {404}, {"tag_not_found"})
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/restore", {"to": c1})
    rid = (r or {}).get("id")
    if code != 200 or not rid or rid in (c1, c2) or get(ctx, v, "/h.txt")[1] != b"v1":
        bad.append(f"restore to c1 -> {code} {str(r)[:100]}")
    ids = [c.get("id") for c in (ctx.req("GET", f"/v1/volumes/{v}/commits?limit=50")[1] or {}).get("commits") or []]
    if c2 not in ids or (rid and rid not in ids):
        bad.append("restore dropped history (c2 or the restore commit missing)")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/restore", {}, retry_503=False)
    err_ok(bad, "restore without to", code, b, {400}, {"bad_request"})
    fname = f"giga-fork-{uuid.uuid4().hex[:8]}"
    t0 = clock()
    code, f, _ = ctx.req("POST", f"/v1/volumes/{v}/fork", {"name": fname, "at": c2})
    ctx.time("volume_fork", (clock() - t0) * 1000)
    if code != 201 or (f or {}).get("name") != fname:
        bad.append(f"fork -> {code} {str(f)[:120]}")
    else:
        vols.names.append(f.get("id") or fname)
        if ((f.get("forked_from") or {}).get("commit_id")) != c2:
            bad.append(f"fork forked_from={f.get('forked_from')}")
        if get(ctx, v=fname, path="/h.txt")[1] != b"v2":
            bad.append("the fork does not hold the forked commit's bytes")
        must_put(ctx, fname, "/h.txt", b"fork-write")
        if get(ctx, v, "/h.txt")[1] != b"v1":
            bad.append("a write to the fork changed the source")
        must_put(ctx, v, "/h.txt", b"source-write")
        if get(ctx, fname, "/h.txt")[1] != b"fork-write":
            bad.append("a write to the source changed the fork")
        code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/fork", {"name": fname}, retry_503=False)
        err_ok(bad, "fork onto a taken name", code, b, {409}, {"volume_exists"})
    code, cf_, _ = ctx.req("GET", f"/v1/volumes/{v}/conflicts")
    if code != 200 or not isinstance((cf_ or {}).get("conflicts"), list) or "more" not in (cf_ or {}):
        bad.append(f"conflicts contract: {code} {str(cf_)[:100]}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/conflicts?after=garbage", retry_503=False)
    err_ok(bad, "conflicts with a bad cursor", code, b, {400}, {"bad_request"})
    code, pub, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {}, timeout=90)
    if code != 200 or not (pub or {}).get("commit_id") or (pub or {}).get("commits") != []:
        bad.append(f"publish with no mounts -> {code} {str(pub)[:120]}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {"mount_id": "mnt_nope"}, retry_503=False)
    err_ok(bad, "publish naming an unknown mount", code, b, {404}, {"mount_not_found"})
    head = (pub or {}).get("commit_id") or c2
    code, wt, _ = ctx.req("GET", f"/v1/volumes/{v}/wait?commit={head}&timeout=5", timeout=30)
    if code not in (200, 408):
        bad.append(f"wait -> {code} {str(wt)[:100]}")
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/wait?commit=not-an-id", retry_503=False)
    err_ok(bad, "wait on a malformed commit id", code, b, {400}, {"bad_request"})
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/wait?commit={head}&timeout=-1", retry_503=False)
    err_ok(bad, "wait with a negative timeout", code, b, {400}, {"bad_request"})
    raise_bad(bad)


@check("volume.deep.fork_refused_leaves_nothing", "volume", needs=("fleet",))
def fork_refused_leaves_nothing(ctx):
    """A refused fork leaves no volume behind and is answered without the fork's copies. Always:
    a fork onto a name the org already uses is refused 409 volume_exists, alone and ten at once,
    and used_volumes does not move. When the org is within 3 volumes of its limit, also: a fork past
    max_volumes is refused 403 quota_exceeded (limit volumes, max, used, requested 1), alone and ten
    at once, with no volume left behind. Metric quota_path_exercised says whether the quota half ran
    (1) or the org was too far from its limit (0); the check never skips on it. Times a fork that
    lands and each refusal."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _fork_refused(ctx, vols)
        finally:
            vols.cleanup()


def _used_volumes(ctx):
    code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
    if code != 200:
        raise Fail(f"GET /v1/volumes/limits -> {code}: {str(lim)[:120]}")
    return (lim or {}).get("max_volumes"), (lim or {}).get("used_volumes")


def _fork_refused(ctx, vols):
    bad = []
    v, _ = vols.make("fr")
    at = must_put(ctx, v, "/f.txt", b"fork-refused")["commit_id"]
    t0 = clock()
    code, f, _ = ctx.req("POST", f"/v1/volumes/{v}/fork", {"name": f"giga-fr-ok-{uuid.uuid4().hex[:8]}", "at": at})
    ctx.time("volume_fork_landed", (clock() - t0) * 1000)
    if code != 201:
        raise Fail(f"fork within the limit -> {code} {str(f)[:120]}")
    vols.names.append(f["id"])
    taken = f["name"]
    mx, used = _used_volumes(ctx)

    def fork(name):
        t = clock()
        c, body, _ = ctx.req("POST", f"/v1/volumes/{v}/fork", {"name": name, "at": at}, retry_503=False)
        return c, body, (clock() - t) * 1000

    code, b, ms = fork(taken)
    ctx.time("volume_fork_refused_taken_name", ms)
    err_ok(bad, "fork onto a taken name", code, b, {409}, {"volume_exists"})
    with cf.ThreadPoolExecutor(10) as ex:
        for code, b, ms in ex.map(fork, [taken] * 10):
            ctx.time("volume_fork_refused_taken_name_parallel", ms)
            err_ok(bad, "one of ten parallel forks onto a taken name", code, b, {409}, {"volume_exists"})
            if code == 201:
                vols.names.append((b or {}).get("id"))
    if _used_volumes(ctx)[1] != used:
        bad.append(f"used_volumes moved from {used} after forks onto a taken name were refused")

    if not (isinstance(mx, int) and isinstance(used, int)) or not 0 <= mx - used <= 3:
        ctx.metric("quota_path_exercised", 0)
        ctx.note(f"quota path not exercised: the org is not within 3 volumes of its limit (max {mx}, used {used})")
        raise_bad(bad)
        return
    ctx.metric("quota_path_exercised", 1)
    for _ in range(mx - used):
        vols.make("fr-fill")
    over = [f"giga-fr-over-{i}-{uuid.uuid4().hex[:6]}" for i in range(11)]
    code, b, ms = fork(over[0])
    ctx.time("volume_fork_refused_quota", ms)
    err_ok(bad, f"fork past max_volumes={mx}", code, b, {403}, {"quota_exceeded"})
    if code == 403 and {k: (b or {}).get(k) for k in ("limit", "max", "used", "requested")} != {"limit": "volumes", "max": mx, "used": mx, "requested": 1}:
        bad.append(f"quota_exceeded body {str(b)[:160]}")
    with cf.ThreadPoolExecutor(10) as ex:
        for code, b, ms in ex.map(fork, over[1:]):
            ctx.time("volume_fork_refused_quota_parallel", ms)
            err_ok(bad, "one of ten parallel forks past the limit", code, b, {403}, {"quota_exceeded"})
            if code == 201:
                vols.names.append((b or {}).get("id"))
    code, page, _ = ctx.req("GET", "/v1/volumes?limit=200")
    left = [x.get("name") for x in (page or {}).get("volumes") or [] if str(x.get("name", "")).startswith("giga-fr-over-")]
    if left:
        bad.append(f"refused forks left volumes behind: {left[:3]}")
    if _used_volumes(ctx)[1] != mx:
        bad.append(f"used_volumes is not {mx} after the refusals past the limit")
    raise_bad(bad)


# ---- with sandboxes ---------------------------------------------------------------------------

@check("volume.deep.mounts_rw_ro_two_sandboxes", "volume", cost="heavy", needs=("fleet",))
def rw_ro(ctx):
    """A mounts the volume read/write at create, B attaches it read-only: A sees files-API data,
    A's 16 MiB write + commit reaches B by pull and the files API byte-exact; B cannot write or
    commit (read_only_mount); publish + wait (volume and per-mount) agree; the volume, A's fork
    and A's clone are refused while mounted (volume_busy); bad mount paths, unknown volume and
    unknown mount are 4xx; detaching B ends its mount, detaching A commits its last write."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("rwro")
            _rw_ro(ctx, v, tpl)
        finally:
            vols.cleanup()


def _rw_ro(ctx, v, tpl):
    bad = []
    pre = os.urandom(2 * MIB)
    must_put(ctx, v, "/seed/pre.bin", pre)
    t0 = clock()
    a, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    ctx.time("create_with_volume_mount", (clock() - t0) * 1000)
    ma = mount_of(ctx, a, "/data")
    if not ma or ma.get("read_only"):
        raise Fail(f"A's /data mount: {ma}")
    wait_mounted(ctx, a, ma["id"])
    if gsha(ctx, a, "/data/seed/pre.bin") != sha(pre):
        bad.append("A does not see the files-API data at /data")
    b, _ = ctx.create(template=tpl)
    mb = attach(ctx, b, v, "/ro", read_only=True)
    code, one, _ = ctx.req("GET", f"/v1/sandboxes/{b}/volumes/{mb}")
    if code != 200 or one.get("mount_path") != "/ro" or one.get("read_only") is not True:
        bad.append(f"GET mount -> {code} {str(one)[:120]}")
    ctx.exec(a, "mkdir -p /data/a && head -c 16M /dev/urandom > /data/a/w.bin && sha256sum /data/a/w.bin | cut -d' ' -f1 > /root/w.sha")
    want = ctx.exec(a, "cat /root/w.sha")[0].strip()
    sandbox_commit(ctx, a, ma["id"])
    pr = pull(ctx, b, mb)
    if gsha(ctx, b, "/ro/a/w.bin") != want:
        bad.append(f"B does not see A's committed write after pull (mounted {pr.get('mounted_commit_id')})")
    code, body, _ = get(ctx, v, "/a/w.bin")
    if sha(body or b"") != want:
        bad.append(f"the files API does not return A's committed bytes: HTTP {code}, {len(body or b'')} bytes")
    out, rc, _ = ctx.exec(b, "echo nope > /ro/b.txt", check_rc=False)
    if rc == 0:
        bad.append("B wrote to a read-only mount")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{b}/volumes/{mb}/commit", {}, retry_503=False)
    err_ok(bad, "commit a read-only mount", code, r, {409}, {"read_only_mount"})
    code, ms, _ = ctx.req("GET", f"/v1/volumes/{v}/mounts")
    if code != 200 or {m.get("id") for m in (ms or {}).get("mounts") or []} != {ma["id"], mb}:
        bad.append(f"volume mounts list: {code} {str(ms)[:160]}")
    ctx.exec(a, "echo published > /data/pub.txt")
    t0 = clock()
    code, pub, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {}, timeout=90)
    ctx.time("publish", (clock() - t0) * 1000)
    if code != 200 or not (pub or {}).get("commit_id"):
        bad.append(f"publish -> {code} {str(pub)[:120]}")
    else:
        x = pub["commit_id"]
        code, w, _ = ctx.req("GET", f"/v1/volumes/{v}/mounts/{mb}/wait?commit={x}&timeout=30", timeout=60)
        if code != 200:
            bad.append(f"per-mount wait for the published commit -> {code} {str(w)[:100]}")
        elif ctx.exec(b, "cat /ro/pub.txt", check_rc=False)[0].strip() != "published":
            bad.append("B's wait said applied but B does not see the published file")
        code, w, _ = ctx.req("GET", f"/v1/volumes/{v}/wait?commit={x}&timeout=30", timeout=60)
        if code != 200:
            bad.append(f"volume wait -> {code} {str(w)[:100]}")
    code, r, _ = ctx.req("DELETE", f"/v1/volumes/{v}", retry_503=False)
    err_ok(bad, "DELETE a mounted volume", code, r, {409}, {"volume_busy"})
    for op in ("fork", "clone"):
        code, r, _ = ctx.req("POST", f"/v1/sandboxes/{a}/{op}", {}, retry_503=False)
        err_ok(bad, f"{op} a sandbox with a mounted volume", code, r, {409}, {"volume_busy"})
        if code in (200, 201, 202) and isinstance(r, dict) and r.get("id"):
            ctx.sandboxes.append(r["id"])
    out, _, _ = ctx.exec(a, "command -v pt-vol >/dev/null || { echo NO-PT-VOL; exit 0; }; pt-vol status /data >/dev/null 2>&1; echo s=$?; "
                            "pt-vol commit /data >/dev/null 2>&1; echo c=$?; pt-vol status /root >/dev/null 2>&1; echo r=$?", check_rc=False)
    if "NO-PT-VOL" in out:
        ctx.note("no pt-vol in the guest")
    elif out.split() != ["s=0", "c=0", "r=4"]:
        bad.append(f"pt-vol exit codes {out.split()} (wanted status 0, commit 0, not-a-volume 4)")
    for path in ("/etc/x", "/", "relative", "/usr/local/x", "/data/inner"):
        code, r, _ = ctx.req("POST", f"/v1/sandboxes/{a}/volumes/_", {"volume": v, "mount_path": path}, timeout=90, retry_503=False)
        err_ok(bad, f"attach at {path!r}", code, r, {400, 409})
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{b}/volumes/_", {"volume": f"giga-nope-{uuid.uuid4().hex[:6]}", "mount_path": "/x"}, timeout=90, retry_503=False)
    err_ok(bad, "attach an unknown volume", code, r, {404}, {"volume_not_found"})
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{NOPE_SBX}/volumes/_", {"volume": v, "mount_path": "/x"}, retry_503=False)
    err_ok(bad, "attach to an unknown sandbox", code, r, {404})
    for m, p in (("GET", ""), ("DELETE", ""), ("POST", "/commit"), ("POST", "/pull")):
        code, r, _ = ctx.req(m, f"/v1/sandboxes/{b}/volumes/mnt_nope{p}", {} if m == "POST" else None, retry_503=False)
        err_ok(bad, f"{m} an unknown mount{p}", code, r, {404}, {"mount_not_found"})
    code, r, _ = ctx.req("DELETE", f"/v1/sandboxes/{b}/volumes/{mb}", timeout=90)
    if code not in (200, 202):
        bad.append(f"detach B -> {code} {str(r)[:100]}")
    g.until(lambda: ctx.req("GET", f"/v1/sandboxes/{b}/volumes/{mb}", retry_503=False)[0] == 404, 60, 2, "B's mount gone")
    ctx.exec(a, "echo final > /data/final.txt")
    t0 = clock()
    code, r, _ = ctx.req("DELETE", f"/v1/sandboxes/{a}/volumes/{ma['id']}", timeout=90)
    ctx.time("detach_with_commit", (clock() - t0) * 1000)
    if code not in (200, 202):
        bad.append(f"detach A -> {code} {str(r)[:100]}")
    g.until(lambda: get(ctx, v, "/final.txt")[1] == b"final\n", 60, 2, "A's last write committed by the detach")
    raise_bad(bad)


@check("volume.deep.shared_mounts_beside_each_other", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def shared_mounts_beside_each_other(ctx):
    """Three sandboxes mount one volume shared, at create and by attach: none is refused by the
    others, and each reads the volume's file. Where exclusive mounts are on for the org, an
    exclusive request beside them is 409 volume_in_use naming the 3 live mounts. A new mount asks
    only for the volume's root and exclusive holders (mountLiveCheckScale.int.test.ts holds the
    row count at 10,000 live mounts); this is what a caller sees."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("beside")
            _shared_beside(ctx, v, tpl)
        finally:
            vols.cleanup()


def _shared_beside(ctx, v, tpl):
    bad = []
    seed = os.urandom(MIB)
    must_put(ctx, v, "/seed.bin", seed)
    boxes = []
    for _ in range(2):
        sid, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
        m = mount_of(ctx, sid, "/data")
        if not m:
            raise Fail(f"{sid} has no /data mount")
        wait_mounted(ctx, sid, m["id"])
        boxes.append(sid)
    c, _ = ctx.create(template=tpl)
    attach(ctx, c, v, "/data")
    boxes.append(c)
    for sid in boxes:
        if gsha(ctx, sid, "/data/seed.bin") != sha(seed):
            bad.append(f"{sid} does not read the volume's file beside the other mounts")
    code, r, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=tpl, root_volume=True,
                         volumes={"/work": {"volume": v, "exclusive": True}}), timeout=180, retry_503=False)
    if code in (200, 201, 202) and isinstance(r, dict) and r.get("id"):
        ctx.sandboxes.append(r["id"])
        bad.append("an exclusive mount was accepted beside 3 live mounts")
    elif code == 409:
        if not isinstance(r, dict) or r.get("code") != "volume_in_use" or r.get("mounts") != 3:
            bad.append(f"exclusive beside 3 mounts -> 409 {str(r)[:200]}, wanted volume_in_use with mounts 3")
    else:
        ctx.note(f"exclusive mounts not on here: an exclusive create -> {code} {str(r)[:120]}")
    raise_bad(bad)


@check("volume.deep.persists_stop_start_delete_subdir", "volume", cost="heavy", needs=("fleet",))
def persists(ctx):
    """A writes 32 MiB + a unicode file to its mount; stop commits it (the files API sees it while
    A is stopped, and attach to a stopped sandbox is 409 sandbox_not_running); a files-API write
    made meanwhile is pulled by the restart; after A is deleted the volume and its bytes remain;
    C mounts only a sub-path and sees exactly that subtree, and its writes land under it."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("persist")
            _persists(ctx, v, tpl)
        finally:
            vols.cleanup()


def _persists(ctx, v, tpl):
    bad = []
    a, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    ma = mount_of(ctx, a, "/data")
    wait_mounted(ctx, a, ma["id"])
    ctx.exec(a, "head -c 32M /dev/urandom > /data/big.bin && printf 'ünï ✓' > '/data/ünï 文件.txt' && "
                "cd /data && sha256sum big.bin 'ünï 文件.txt' > /root/vol.sha && cut -d' ' -f1 /root/vol.sha | head -1")
    want = ctx.exec(a, "cut -d' ' -f1 /root/vol.sha | head -1")[0].strip()
    g.stop(ctx, a)
    code, body, _ = get(ctx, v, "/big.bin")
    if sha(body) != want:
        bad.append(f"after stop the files API answers HTTP {code} with {len(body)} bytes of big.bin, not A's "
                   f"(stop did not commit?): {bytes(body[:120]) if code != 200 else b''!r}")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{a}/volumes/_", {"volume": v, "mount_path": "/other"}, retry_503=False)
    err_ok(bad, "attach to a stopped sandbox", code, r, {409}, {"sandbox_not_running"})
    must_put(ctx, v, "/while-stopped.txt", b"api-write")
    g.start(ctx, a)
    g.until(lambda: (mount_of(ctx, a, "/data") or {}).get("state") == "mounted", 90, 2, "A's mount back after start")
    out, rc, _ = ctx.exec(a, "cd /data && sha256sum -c --quiet /root/vol.sha", check_rc=False)
    if rc != 0:
        bad.append(f"after stop->start the mount lacks A's data: rc={rc} {out[-120:]!r}")
    # A memory resume keeps the VM's filesystem, so a write made while stopped comes in through the
    # mount's drive sync, just after the box is running. Lane 2026-11-06 23:13:58 UTC: running at
    # .293, a read here at about .499, the sync applied at .708.
    g.until(lambda: "api-write" in ctx.exec(a, "cat /data/while-stopped.txt", check_rc=False)[0], 15, 0.25,
            "the API write made while A was stopped reaching its mount")
    ctx.delete(a)
    g.until(lambda: g.state_of(ctx, a) in (None, "deleted"), 120, 2, "A deleted")
    code, vb, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200:
        bad.append(f"the volume is gone after its sandbox was deleted: {code}")
    if sha(get(ctx, v, "/big.bin")[1]) != want:
        bad.append("the volume's bytes changed after its sandbox was deleted")
    must_put(ctx, v, "/users/42/hello.txt", b"for-42")
    c, _ = ctx.create(template=tpl, volumes={"/home/app": {"volume": v, "subdir": "/users/42"}})
    mc = mount_of(ctx, c, "/home/app")
    wait_mounted(ctx, c, mc["id"])
    out = ctx.exec(c, "cat /home/app/hello.txt; ls /home/app | sort | tr '\\n' ' '")[0]
    if not out.startswith("for-42") or "big.bin" in out:
        bad.append(f"the sub-path mount shows {out[:120]!r}, wanted only /users/42")
    ctx.exec(c, "echo from-c > /home/app/c.txt")
    sandbox_commit(ctx, c, mc["id"])
    if get(ctx, v, "/users/42/c.txt")[1] != b"from-c\n":
        bad.append("a write in the sub-path mount did not land under /users/42")
    raise_bad(bad)


@check("volume.deep.large_save_many_paths_reads_back", "volume", cost="heavy", needs=("fleet",))
def large_save_many_paths(ctx):
    """A mount saves thousands of changed paths and tens of MiB of new data, twice. Each commit
    lands, and the volume then reads back byte for byte from another sandbox and the files API."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("largesave")
            _large_save(ctx, v)
        finally:
            vols.cleanup()


def _large_save(ctx, v):
    bad = []
    a, _ = ctx.create(volumes={"/data": {"volume": v}})
    ma = mount_of(ctx, a, "/data")
    wait_mounted(ctx, a, ma["id"])
    want1 = ctx.exec(a, "cd /data && mkdir -p t && i=0; while [ $i -lt 4000 ]; do echo v1-$i > t/f$i; i=$((i+1)); done; "
                        "head -c 64M /dev/urandom > big.bin && sha256sum big.bin | cut -d' ' -f1", timeout_ms=240000)[0].strip()
    sandbox_commit(ctx, a, ma["id"])
    want2 = ctx.exec(a, "cd /data && i=0; while [ $i -lt 3000 ]; do echo v2-$i > t/f$i; i=$((i+1)); done; "
                        "head -c 64M /dev/urandom > big2.bin && sha256sum big2.bin | cut -d' ' -f1", timeout_ms=240000)[0].strip()
    sandbox_commit(ctx, a, ma["id"])
    for path, want in (("/big.bin", want1), ("/big2.bin", want2)):
        if sha(get(ctx, v, path)[1]) != want:
            bad.append(f"the files API has other bytes for {path} after the save")
    for path, want in (("/t/f17", b"v2-17\n"), ("/t/f3500", b"v1-3500\n")):
        got = get(ctx, v, path)[1]
        if got != want:
            bad.append(f"{path} reads {got[:20]!r}, wanted {want!r}")
    b, _ = ctx.create(volumes={"/data": {"volume": v}})
    mb = mount_of(ctx, b, "/data")
    wait_mounted(ctx, b, mb["id"])
    out = ctx.exec(b, "ls /data/t | wc -l; cat /data/t/f2999; sha256sum /data/big2.bin | cut -d' ' -f1", timeout_ms=120000)[0].split()
    if out != ["4000", "v2-2999", want2]:
        bad.append(f"a second sandbox sees {out!r}")
    raise_bad(bad)


# The host's stored line for one mount commit: vold logs "commit vc_... behind: ... new=N (B) dedup=M" for a
# save stored after its ack (chunkbehind.go) and "commit vc_... chunked: ... new=N (B) dedup=M" for one
# stored before it (commit.go).
STORED_LINE = re.compile(r"commit (vc_\w+) (?:behind|chunked): .*? new=(\d+) \(\d+ B\) dedup=(\d+)")
# The host's chunk-catalog cache, once a minute while claims run (host-agent vol_chunks.go).
CACHE_LINE = re.compile(r"vol chunk catalog cache: last minute (\d+) chunks answered here, (\d+) asked of the catalog")


def _host_log(ctx, sid, since, grep):
    return g.host_ssh(f"sudo -n journalctl -u platinum-host-agent --since {shlex.quote(since)} --no-pager -o cat | grep -F -- {shlex.quote(grep)}",
                      timeout=90, ctx=ctx, sid=sid)


def stored_by_commit(log_text):
    """{commit: (new, dedup)} from the host's stored lines in log_text (the last line per commit wins)."""
    out = {}
    for line in (log_text or "").splitlines():
        m = STORED_LINE.search(line)
        if m:
            out[m.group(1)] = (int(m.group(2)), int(m.group(3)))
    return out


def _stored(ctx, sid, since, commit, timeout=240):
    """(new chunks, deduped chunks) of one mount commit, from the host's stored line."""
    seen = {}

    def ok():
        for line in _host_log(ctx, sid, since, f"commit {commit} ").splitlines():
            m = STORED_LINE.search(line)
            if m and m.group(1) == commit:
                seen["v"] = (int(m.group(2)), int(m.group(3)))
                return True
        return False
    g.until(ok, timeout, 3, f"the host's stored line for {commit} (a format 2 volume's chunked save)")
    return seen["v"]


@check("volume.deep.catalog_cache_same_bytes_two_volumes", "volume", cost="heavy", needs=("fleet",))
def catalog_cache_same_bytes(ctx):
    """One sandbox mounts two volumes and saves the same 24 MiB of random bytes to each, one after the
    other. The first save stores them; the second's chunks are answered by the host's chunk-catalog
    cache (the first save's stored chunks, same org, same host), not asked of the control plane's
    catalog, and it stores at most a fifth of what the first stored (block edges and file system
    metadata differ between the two volumes; a missed dedup stores about as much as the first). Both
    volumes read back byte for byte through the files API and from the guest: a cached chunk ref that
    pointed anywhere wrong would corrupt the second."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            va, _ = vols.make("ccache-a")
            vb, _ = vols.make("ccache-b")
            _catalog_cache_same_bytes(ctx, va, vb, tpl)
        finally:
            vols.cleanup()


def _catalog_cache_same_bytes(ctx, va, vb, tpl):
    bad = []
    sid, _ = ctx.create(template=tpl, volumes={"/a": {"volume": va}, "/b": {"volume": vb}})
    ma, mb = mount_of(ctx, sid, "/a"), mount_of(ctx, sid, "/b")
    if not ma or not mb:
        raise Fail(f"mounts at create: /a {ma}, /b {mb}")
    wait_mounted(ctx, sid, ma["id"])
    wait_mounted(ctx, sid, mb["id"])
    since = g.host_ssh("date -u '+%Y-%m-%d %H:%M:%S UTC'", timeout=30, ctx=ctx, sid=sid).strip()
    if not since:
        raise Fail("the sandbox's host did not answer its clock")
    want = ctx.exec(sid, "head -c 24M /dev/urandom > /a/blob && sha256sum /a/blob | cut -d' ' -f1", timeout_ms=120000)[0].strip()
    ca = sandbox_commit(ctx, sid, ma["id"])["commit_id"]
    new_a, dedup_a = _stored(ctx, sid, since, ca)
    if new_a < 64:
        # A sync of the mount between the write and this save can store most of the bytes itself, leaving this
        # save little that is new (37c92f358 gate 2026-11-14: new=41 dedup=41 here, then 680 deduped by the
        # second save). Every save of the fresh volume since the write counts as the first save's chunks.
        hist = (ctx.req("GET", f"/v1/volumes/{va}/commits?limit=20")[1] or {}).get("commits") or []
        ids = {c.get("id") for c in hist} - {ca}
        earlier = {c: v for c, v in stored_by_commit(_host_log(ctx, sid, since, "commit vc_")).items() if c in ids}
        if earlier:
            ctx.note(f"earlier saves of /a since the write: {earlier}")
            new_a += sum(n for n, _ in earlier.values())
            dedup_a += sum(d for _, d in earlier.values())
    time.sleep(3)  # the save's reports to the catalog (which fill the host's cache) run just behind its stored line
    ctx.exec(sid, "cp /a/blob /b/blob && sync", timeout_ms=120000)
    cb = sandbox_commit(ctx, sid, mb["id"])["commit_id"]
    new_b, dedup_b = _stored(ctx, sid, since, cb)
    ctx.note(f"first save {ca}: new={new_a} dedup={dedup_a}; second save {cb}: new={new_b} dedup={dedup_b}")
    if new_a < 64:
        bad.append(f"the first save stored {new_a} new chunks for 24 MiB of random bytes: they did not go through the chunk writer")
    if new_b > max(32, new_a // 5):
        bad.append(f"the second save stored {new_b} new chunks of the {new_a} the first stored on the same host (dedup {dedup_b})")
    got = {}

    def cached():
        got["n"] = sum(int(m.group(1)) for m in map(CACHE_LINE.search, _host_log(ctx, sid, since, "vol chunk catalog cache:").splitlines()) if m)
        return got["n"] >= new_a // 2
    try:
        g.until(cached, 100, 5, "the host's catalog cache answering the second save")  # its line comes once a minute
    except Fail:
        bad.append(f"the host's chunk-catalog cache answered {got.get('n', 0)} chunks since {since}; the second save alone "
                   f"asks about ~{new_a} the first stored (wanted >= {new_a // 2})")
    for v in (va, vb):
        code, body, _ = get(ctx, v, "/blob")
        if code != 200 or sha(body or b"") != want:
            bad.append(f"files API {v} /blob -> {code}, sha {sha(body or b'')[:12]}, wanted {want[:12]}")
    if gsha(ctx, sid, "/b/blob") != want:
        bad.append("the guest reads other bytes at /b/blob")
    raise_bad(bad)


@check("volume.deep.two_writers_merge", "volume", cost="heavy", needs=("fleet",))
def two_writers(ctx):
    """Two read/write mounts: different files from each both survive the two commits (each sees
    both after pull); the same file written by both ends as the LATER commit's bytes everywhere."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("merge")
            _two_writers(ctx, v, tpl)
        finally:
            vols.cleanup()


def _two_writers(ctx, v, tpl):
    bad = []
    a, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    b, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    ma, mb = mount_of(ctx, a, "/data")["id"], mount_of(ctx, b, "/data")["id"]
    wait_mounted(ctx, a, ma)
    wait_mounted(ctx, b, mb)
    ctx.exec(a, "echo from-a > /data/a.txt")
    ctx.exec(b, "echo from-b > /data/b.txt")
    sandbox_commit(ctx, a, ma)
    sandbox_commit(ctx, b, mb)
    pull(ctx, a, ma)
    pull(ctx, b, mb)
    for s, nm in ((a, "A"), (b, "B")):
        out = ctx.exec(s, "cat /data/a.txt /data/b.txt", check_rc=False)[0].split()
        if out != ["from-a", "from-b"]:
            bad.append(f"{nm} sees {out} after both commits and a pull")
    if get(ctx, v, "/a.txt")[1] != b"from-a\n" or get(ctx, v, "/b.txt")[1] != b"from-b\n":
        bad.append("the files API lacks one writer's file")
    # Last-commit-wins, with an order the platform cannot reorder. Writing both
    # first and committing A then B raced vold's background (cadence) commit:
    # B's write often landed on its own before A's explicit commit, A's commit
    # then really was the last to land, and B's explicit commit was a correct
    # noop — the documented rule held, the check's assumption did not (flaky
    # 2 in 4 on dev, 2026-10-17). Now A's write is committed before B even
    # writes, while B's mount still sits on the base without A's file: B's
    # change lands after A's whichever commit carries it (explicit or cadence).
    ctx.exec(a, "echo same-from-a > /data/same.txt")
    sandbox_commit(ctx, a, ma)
    if get(ctx, v, "/same.txt")[1] != b"same-from-a\n":
        bad.append("A's committed same.txt is not on the volume")
    ctx.exec(b, "echo same-from-b > /data/same.txt")
    rb = sandbox_commit(ctx, b, mb)
    final = get(ctx, v, "/same.txt")[1]
    if final != b"same-from-b\n":
        bad.append(f"same file from two writers ended {final!r}, not the later commit's (last-commit-wins); B's result {str(rb)[:160]}")
    pull(ctx, a, ma)
    if ctx.exec(a, "cat /data/same.txt")[0].strip() != "same-from-b":
        bad.append("A does not converge on the merged file after pull")
    raise_bad(bad)


@check("volume.deep.retention_reads_only_what_changed", "volume", needs=("fleet",))
def retention_reads_only_what_changed(ctx):
    """One volume's turn of the hourly retention pass (POST /internal/admin/vol/gc/run with
    retain_volume): a volume nothing touched since its last read is not read again, the daily
    re-read still reaches it, a commit made after a skip is seen on the next turn, and the file
    in that commit reads back. Needs the target's admin token (skipped without one)."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no admin token for this target")
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("retain")
            vid = made.get("id") or v

            def read(now_ms=None):
                body = {"retain_volume": vid, **({"now_ms": now_ms} if now_ms else {})}
                r = admin_req(ctx, "POST", "/internal/admin/vol/gc/run", body)
                got = (r or {}).get("retention") if isinstance(r, dict) else None
                if not isinstance(got, dict) or got.get("volumes") not in (0, 1):
                    raise Fail(f"gc/run retain_volume -> {str(r)[:200]}")
                return got["volumes"]

            bad = []
            read()  # the first read: the hourly pass may already have made it
            if read() != 0:
                bad.append("a volume nothing changed on was read again")
            if read(int((time.time() + 25 * 3600) * 1000)) != 1:
                bad.append("the daily re-read did not reach an idle volume")
            if read() != 0:
                bad.append("the volume stayed due after its daily re-read")
            must_put(ctx, v, "/kept.txt", b"after a skip")
            if read() != 1:
                bad.append("a commit made after a skip was not read")
            if get(ctx, v, "/kept.txt")[1] != b"after a skip":
                bad.append("the committed file did not read back")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.stored_budget_alert_levels", "volume", needs=("fleet",))
def stored_budget_alert_levels(ctx):
    """The stored-bytes alert decision on a live control plane (GET
    /internal/admin/vol/stored-budget-alerts/preview, which sends and records nothing): an org
    that stores real bytes reads as no mail at 50% of a budget, a mail at the 70% level at 75%,
    and a mail at the 90% level at 95%. Needs the target's admin token (skipped without one)."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no admin token for this target")
    org = ctx.req("GET", "/v1/me")[1].get("orgId")

    def preview(budget=None):
        extra = f"&budget_gib={budget!r}" if budget else ""
        r = admin_req(ctx, "GET", f"/internal/admin/vol/stored-budget-alerts/preview?org_id={g.q(org)}{extra}")
        if not isinstance(r, dict) or "pct" not in r:
            raise Fail(f"preview -> {str(r)[:200]}")
        return r

    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("budget")
            must_put(ctx, v, "/blob.bin", os.urandom(MIB))
            end = time.time() + 60
            used = 0
            while time.time() < end and used <= 0:
                used = preview(1024)["used_bytes"]
                time.sleep(2 if used <= 0 else 0)
            if used <= 0:
                raise Fail("the org's stored bytes stayed 0 after a 1 MiB write")
            bad = []
            for share, level, mail in ((0.50, 0, False), (0.75, 70, True), (0.95, 90, True)):
                r = preview(used / (1024 ** 3) / share)
                if r.get("level") != level or r.get("mail") is not mail:
                    bad.append(f"at {share:.0%} of a budget: {str(r)[:160]}")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.live_convert_finish_beside_writer", "volume", cost="heavy", needs=("fleet",))
def live_convert_finish(ctx):
    """The last step of a live format conversion (POST /internal/admin/vol/convert finish=true)
    runs while a sandbox writes to the volume: the host converts the head again, leaves the
    recipes the mount stored as they are and verifies every block; the guest keeps writing
    through it (no write stalls past 2 s) and its files read back byte-exact afterwards. Needs
    the target's admin token (skipped without one)."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no admin token for this target")
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("livecv")
            sid, _ = ctx.create(volumes={"/data": {"volume": v}})
            ctx.exec(sid, "mkdir -p /data/w && for i in $(seq 1 200); do head -c 65536 /dev/urandom > /data/w/s$i.bin; done; sync")
            # A writer that times each write+fsync while the finish runs. A managed process, not
            # `nohup ... &` inside an exec: an exec's children end when it returns, so that writer
            # never wrote a line and the check read no /root/lat (f4e7c6088 gate, 2026-11-08).
            writer = ("i=0; while [ ! -e /root/stop ]; do i=$((i+1)); t0=$(date +%s%N); "
                      "head -c 65536 /dev/urandom > /data/w/l$i.bin; sync /data/w/l$i.bin; "
                      "echo $(( ($(date +%s%N) - t0) / 1000000 )) >> /root/lat; sleep 0.2; done")
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": ["sh", "-c", writer]}, timeout=60)
            if code not in (200, 201):
                raise Fail(f"start the writer -> {code}: {str(b)[:160]}")
            for _ in range(50):   # it is writing before the finish starts
                if ctx.exec(sid, "test -s /root/lat && echo ok || true")[0].strip() == "ok":
                    break
                time.sleep(0.2)
            else:
                raise Fail("the writer never logged a write")
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=120)
            if code != 200:
                raise Fail(f"commit -> {code}: {str(b)[:160]}")
            org = ctx.req("GET", "/v1/me")[1].get("orgId")
            r = admin_req(ctx, "POST", "/internal/admin/vol/convert", {"volume": made.get("id") or v, "org_id": org, "finish": True, "wait": True})
            bad = []
            if not isinstance(r, dict) or r.get("state") != "done":
                bad.append(f"finish -> {str(r)[:200]}")
            elif (r.get("result") or {}).get("verified") is not True or r.get("vol_format") != 2:
                bad.append(f"finish did not verify: {str(r)[:200]}")
            ctx.exec(sid, "touch /root/stop; sleep 1; sync")
            worst = max([int(x) for x in ctx.exec(sid, "cat /root/lat")[0].split() if x.isdigit()] or [0])
            ctx.metric("live_finish_write_max_ms", worst)
            if worst > 2000:
                bad.append(f"a guest write took {worst} ms while the finish ran")
            want = ctx.exec(sid, "cd /data/w && ls | sort | xargs sha256sum | sha256sum | cut -d' ' -f1")[0].strip()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=120)
            if code != 200:
                bad.append(f"final commit -> {code}")
            ctx.delete(sid)
            rd, _ = ctx.create(volumes={"/data": {"volume": v, "read_only": True}})
            got = ctx.exec(rd, "cd /data/w && ls | sort | xargs sha256sum | sha256sum | cut -d' ' -f1")[0].strip()
            if got != want:
                bad.append(f"files read back from the saved head differ (guest {want[:12]}, head {got[:12]})")
            raise_bad(bad)
        finally:
            vols.cleanup()


@check("volume.deep.mount_waits_for_a_deleted_writer", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def mount_waits_for_a_deleted_writer(ctx):
    """A writer leaves without committing: A writes 8 MiB to its read/write mount and is deleted at
    once, beside a read-only reader R. A mount made right after the delete returns (B) waits for A's
    final save, or is refused 409 volume_flushing and retried, and then reads A's bytes: a new
    mount never opens at the head from before a departing writer's last data. The check reads the
    volume's writers only (departingWriterCases / departingWriterScale int tests); this is what a
    caller sees."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("departing")
            _mount_waits_for_deleted_writer(ctx, v, tpl)
        finally:
            vols.cleanup()


def _mount_waits_for_deleted_writer(ctx, v, tpl):
    must_put(ctx, v, "/seed.txt", b"seed")
    r, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v, "read_only": True}})
    wait_mounted(ctx, r, mount_of(ctx, r, "/data")["id"])
    a, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    wait_mounted(ctx, a, mount_of(ctx, a, "/data")["id"])
    want = ctx.exec(a, "head -c 8M /dev/urandom > /data/last.bin && sha256sum /data/last.bin | cut -d' ' -f1")[0].strip()
    t0 = clock()
    if ctx.delete(a) not in (200, 202, 204):
        raise Fail("delete of the writer did not answer")
    end, refused, b = time.time() + 120, 0, None
    while b is None:
        code, body, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=tpl, volumes={"/data": {"volume": v}}),
                                timeout=180, retry_503=False)
        if code in (200, 201, 202) and isinstance(body, dict) and body.get("id"):
            ctx.adopt(body["id"])
            b = body["id"]
        elif code == 409 and isinstance(body, dict) and body.get("code") == "volume_flushing":
            refused += 1
            if time.time() > end:
                raise Fail(f"a mount was refused volume_flushing for 120 s after the writer's delete: {str(body)[:160]}")
            time.sleep(float(body.get("retry_after") or 5))
        else:
            raise Fail(f"a mount after the writer's delete -> {code}: {str(body)[:200]}")
    if code == 202 or body.get("wait_timed_out"):
        ctx.wait_state(b, {"running"}, timeout=180)
    wait_mounted(ctx, b, mount_of(ctx, b, "/data")["id"])
    ctx.time("mount_after_writer_delete", (clock() - t0) * 1000)
    ctx.metric("volume_flushing_refusals", refused)
    got = gsha(ctx, b, "/data/last.bin")
    if got != want:
        raise Fail(f"the mount made after the writer's delete does not hold its last write (sha {got}, wanted {want})")


@check("volume.deep.root_disk_restart_keeps_files_with_no_hold", "volume", cost="heavy", needs=("fleet",))
def root_disk_restart_no_hold(ctx):
    """A sandbox whose root disk is a volume is stopped and started: files written before the stop
    are there after the start, and the start, with no conversion asked of it, is not held. The
    start's hold only runs for a root disk with a verified no-flip conversion (vol/convert.ts)."""
    sid, _ = ctx.create(root_volume=True, shape=(2, 2048, 20))
    ctx.exec(sid, "head -c 8388608 /dev/urandom > /root/keep.bin; sha256sum /root/keep.bin > /root/keep.sum; sync")
    want = ctx.exec(sid, "cat /root/keep.sum")[0].split()[0]
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    if code != 200:
        raise Fail(f"stop -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=120)
    t0 = time.time()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"start -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=120)
    took = time.time() - t0
    if took > 40:
        raise Fail(f"the start took {took:.0f} s with nothing to convert: it held")
    got = ctx.exec(sid, "sha256sum /root/keep.bin")[0].split()[0]
    if got != want:
        raise Fail(f"the file changed across the restart: {want} -> {got}")
    ctx.metric("root_restart_s", round(took, 2))


@check("volume.deep.folder_cap_limits_the_file_api", "volume", kind="correctness", cost="light", needs=("fleet",))
def folder_cap_limits_the_file_api(ctx):
    """The folder cap (sub_path_max_bytes) limits the file API, not a mount: an upload plan past it
    into a folder a sandbox mounts is 422 sub_path_too_large with its numbers, the same plan into a
    folder nobody mounts is accepted, and the folder reports mountable."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, lim, _ = ctx.req("GET", "/v1/volumes/limits")
            cap, top = int(lim["sub_path_max_bytes"]), int(lim["max_bytes_per_volume"])
            if cap >= top:
                raise Skip(f"this org's folder cap {cap} is its volume size {top}: no plan fits between them")
            v, _ = vols.make("foldercap", size_gb=top // (1 << 30))
            _folder_cap(ctx, v, cap)
        finally:
            vols.cleanup()


def _folder_cap(ctx, v, cap):
    must_put(ctx, v, "/held/readme.txt", b"held")
    a, _ = ctx.create(volumes={"/m": {"volume": v, "subdir": "/held"}})
    n = cap + (1 << 30)
    blocks = [hashlib.sha256(b"x").hexdigest()] * ((n + (1 << 20) - 1) // (1 << 20))
    plan = lambda p: ctx.req("POST", f"/v1/volumes/{v}/files/upload", {"overwrite": True, "files": [{"path": p, "size": n, "blocks": blocks}]}, timeout=60)
    code, b, _ = plan("/held/huge.bin")
    if code != 422 or not isinstance(b, dict) or b.get("code") != "sub_path_too_large" or int(b.get("max", -1)) != cap or b.get("path") != "/held":
        raise Fail(f"a plan past the cap into a mounted folder -> {code}: {str(b)[:200]}")
    code, b, _ = plan("/open/huge.bin")
    if code != 200 or not isinstance(b, dict) or not b.get("upload_id"):
        raise Fail(f"the same plan into a folder nobody mounts -> {code}: {str(b)[:200]}")
    ctx.req("DELETE", f"/v1/volumes/{v}/files/upload/{b['upload_id']}", timeout=30)
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/files/usage?path=/held")
    if code != 200 or b.get("mountable") is not True:
        raise Fail(f"files/usage of a folder -> {code}: {str(b)[:200]}")


@check("volume.deep.many_writers_one_file_keep_every_version", "volume", kind="correctness", cost="heavy")
def many_writers_one_file(ctx):
    """Six read/write mounts of one drive-mode volume each replace the same file with their own bytes
    and commit at once. After the merges settle, every writer's bytes are on the volume exactly once,
    at the file's name or one conflict copy beside it, and GET /v1/volumes/{v}/conflicts lists each
    copy once. A path used to keep at most 3 copies: from the fifth writer on, versions vanished with
    no copy and no conflict entry (hosts/host-agent/internal/volimg/merge.go)."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("writers", sync_mode="drive")
            _many_writers(ctx, v, tpl, 6)
        finally:
            vols.cleanup()


def _many_writers(ctx, v, tpl, n):
    must_put(ctx, v, "/contested.txt", b"base\n")
    boxes = []
    for _ in range(n):
        sid, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
        boxes.append((sid, mount_of(ctx, sid, "/data")["id"]))
    for sid, mid in boxes:
        wait_mounted(ctx, sid, mid)
    want = {}
    for i, (sid, _) in enumerate(boxes):
        want[sha(f"writer {i} {sid}\n".encode())] = i

    def write(i):
        sid, mid = boxes[i]
        ctx.exec(sid, f"printf 'writer {i} {sid}\\n' > /data/.w && mv /data/.w /data/contested.txt")
        sandbox_commit(ctx, sid, mid)

    with cf.ThreadPoolExecutor(n) as ex:
        list(ex.map(write, range(n)))
    copy_name = re.compile(r"^/contested \(conflict [^()]*\)\.txt$")
    t0, seen = clock(), {}
    while True:
        code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/")
        if code != 200:
            raise Fail(f"list the volume -> {code}: {str(ls)[:160]}")
        paths = [e.get("path") for e in (ls or {}).get("entries") or []
                 if e.get("path") == "/contested.txt" or copy_name.match(e.get("path") or "")]
        seen = {}
        for p in paths:
            seen.setdefault(sha(get(ctx, v, p)[1]), []).append(p)
        if all(len(seen.get(s, [])) >= 1 for s in want) or clock() - t0 > 240:
            break
        time.sleep(5)
    ctx.metric("all_versions_settled_s", round(clock() - t0, 1))
    bad = []
    for s, i in want.items():
        if len(seen.get(s, [])) != 1:
            bad.append(f"writer {i}'s bytes are at {seen.get(s, [])}, want exactly one path")
    copies = [p for ps in seen.values() for p in ps if p != "/contested.txt"]
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/conflicts?limit=500")
    listed = [c.get("path") for c in (b or {}).get("conflicts") or [] if copy_name.match(c.get("path") or "")]
    if code != 200 or sorted(set(listed)) != sorted(copies) or len(listed) != len(set(listed)):
        bad.append(f"conflicts lists {listed}, want each copy on the volume once: {copies}")
    ctx.metric("conflict_copies", len(copies))
    raise_bad(bad)


@check("volume.deep.exclusive_template_one_writer", "volume", cost="heavy")
def exclusive_template_one_writer(ctx):
    """A sandbox that boots from its template mounts a volume exclusively (docs/volumes.md,
    Exclusive mounts). While it exists, a second create on the volume answers 409 volume_in_use
    naming it (holder_deleted false, no retry_after), and a memory snapshot of it answers 409
    exclusive_volume. Once it is deleted, the next create is told to retry (volume_in_use with
    holder_deleted true and retry_after, or volume_flushing) until the volume is released, and
    then mounts it exclusively: never two writers at once. Skipped where the org's
    exclusive-mount gate is off (the create answers 404 not_found)."""
    _tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("excl")
            _exclusive_template(ctx, v, tpl)
        finally:
            vols.cleanup()


def _exclusive_template(ctx, v, tpl):
    bad = []
    spec = {"/workspace": {"volume": v, "exclusive": True, "share": "private"}}
    ctx.reserve()
    code, a, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=tpl, volumes=spec), timeout=180, retry_503=False)
    if code == 404 and isinstance(a, dict) and a.get("code") == "not_found":
        raise Skip(f"exclusive mounts are not enabled for this org on {ctx.t.name}")
    if code not in (200, 201, 202) or not isinstance(a, dict) or not a.get("id"):
        raise Fail(f"create A with an exclusive mount -> {code}: {str(a)[:200]}")
    aid = a["id"]
    ctx.adopt(aid)
    ctx.wait_state(aid, {"running"}, timeout=180)
    ma = mount_of(ctx, aid, "/workspace")
    if not ma or ma.get("exclusive") is not True:
        bad.append(f"A's /workspace mount is not exclusive: {str(ma)[:160]}")
    else:
        wait_mounted(ctx, aid, ma["id"])

    ctx.reserve()
    made = []

    def create_b():
        code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=tpl, volumes=spec, wait=False),
                             timeout=180, retry_503=False)
        b = b if isinstance(b, dict) else {}
        if code in (200, 201, 202) and b.get("id"):
            made.append(b["id"])
            ctx.adopt(b["id"])
        return code, b

    code, b = create_b()
    if made:
        raise Fail(f"B was created on the volume A holds exclusively: {made[0]}")
    err_ok(bad, "create B while A holds the volume", code, b, {409}, {"volume_in_use"})
    if code == 409 and (b.get("sandbox_id") != aid or b.get("holder_deleted") is not False or "retry_after" in b):
        bad.append(f"B's refusal while A lives: sandbox_id {b.get('sandbox_id')}, holder_deleted {b.get('holder_deleted')}, "
                   f"retry_after {b.get('retry_after')}")
    code, s, _ = ctx.req("POST", f"/v1/sandboxes/{aid}/snapshot", {}, retry_503=False)
    err_ok(bad, "memory snapshot of A", code, s, {409}, {"exclusive_volume"})

    status = ctx.delete(aid)
    if status not in (200, 202, 204, 404):
        raise Fail(f"delete A -> {status}")
    end = time.time() + 240
    refusals = []
    while time.time() < end and not made:
        code, b = create_b()
        if made:
            break
        retryable = code == 409 and bool(b.get("retry_after")) and (
            (b.get("code") == "volume_in_use" and b.get("holder_deleted") is True) or b.get("code") == "volume_flushing")
        if not retryable:
            bad.append(f"create B after A's delete -> {code} {str(b)[:160]} (wanted 201, or a 409 with retry_after)")
            break
        refusals.append(b.get("code"))
        time.sleep(min(float(b.get("retry_after") or 5), 10))
    if not made:
        bad.append(f"B was never created after A's delete ({len(refusals)} refusals: {sorted(set(refusals))})")
    else:
        ctx.wait_state(made[0], {"running"}, timeout=180)
        mb = mount_of(ctx, made[0], "/workspace")
        if not mb or mb.get("exclusive") is not True:
            bad.append(f"B's /workspace mount is not exclusive: {str(mb)[:160]}")
    raise_bad(bad, "exclusive mount on a template sandbox: ")


@check("volume.deep.root_volume_goes_with_its_sandbox", "volume", kind="correctness", cost="heavy")
def root_volume_goes_with_its_sandbox(ctx):
    """A sandbox whose root disk is a volume is deleted: its root volume reads back while the box
    lives and is gone (404) within three minutes of the delete, by the delete's own reap or the
    minute reaper's pass over live sandbox-owned volumes (vol/rootVolume.ts reapRootVolumes). The
    plan that pass reads with is asserted by stallReadIndexes.int.test.ts; this is what a caller sees."""
    sid, _ = ctx.create(root_volume=True)
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    roots = [m for m in (b.get("volume_mounts") or []) if m.get("mount_path") == "/"] if code == 200 and isinstance(b, dict) else []
    if not roots or not roots[0].get("volume_id"):
        raise Fail(f"no root mount on a root_volume sandbox: HTTP {code} {str(b)[:200]}")
    vid = roots[0]["volume_id"]
    code, b, _ = ctx.req("GET", f"/v1/volumes/{vid}", timeout=30)
    if code != 200:
        raise Fail(f"the live sandbox's root volume -> {code}: {str(b)[:160]}")
    t0 = time.time()
    if ctx.delete(sid) not in (200, 202, 204, 404):
        raise Fail("delete of the root_volume sandbox did not answer")
    while True:
        code, b, _ = ctx.req("GET", f"/v1/volumes/{vid}", timeout=30)
        if code == 404:
            break
        if code != 200:
            raise Fail(f"root volume read after delete -> {code}: {str(b)[:160]}")
        if time.time() - t0 > 180:
            raise Fail(f"the root volume {vid} outlived its deleted sandbox by 180 s")
        time.sleep(5)
    ctx.metric("root_volume_reaped_s", round(time.time() - t0, 1))


@check("volume.deep.node_share_attachments_come_and_go", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def node_share_attachments_come_and_go(ctx):
    """Two sandboxes mount one volume with share "node" and read the same file from the host's
    replica; each detach ends only its own mount (the other still reads), and after both are gone
    a third sandbox mounts it node-shared again. Placement counts a replica's attachments, every
    detach asks whether any is left, and the idle reaper closes a replica with none: all read a
    replica's live attachments (replicaMountsIndex.int.test.ts asserts the plans). The sandboxes
    run the default template, whose guest reports nodefs (a fresh from-image template's does not:
    guest_lacks_nodefs), and A and B are placed on one replica (_node_shared_sandbox)."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("nodeshare", sync_mode="drive")
            _node_share_come_and_go(ctx, v)
        finally:
            vols.cleanup()


@check("volume.deep.node_share_publish_commits_each_replica_once", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def node_share_publish_commits_each_replica_once(ctx):
    """POST /v1/volumes/:v/commit on a node-shared volume commits each host's replica once: three
    sandboxes sharing it answer 200 with one entry per replica (replica_id, host_id; no entry per
    sandbox, none repeats a host), and a file written before the commit reads back at its id.
    Before, the publish sent one commit per sandbox, each failed mount_gone, and it answered 404.
    The sandboxes run the default template: node sharing needs a guest whose template reports the
    nodefs capability, and the run's fresh from-image template has none until a mount reports them (guest_lacks_nodefs)."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("nodecommit", sync_mode="drive")
            _node_share_publish(ctx, v)
        finally:
            vols.cleanup()


# Placement reasons a node request gets while the volume's previous replica is still closing.
_REPLICA_CLOSING = ("replica_closing", "replica_elsewhere")


def _node_share_come_and_go(ctx, v):
    bad = []
    seed = os.urandom(MIB)
    must_put(ctx, v, "/seed.bin", seed)
    want = sha(seed)

    def mount_id(sid):
        m = mount_of(ctx, sid, "/shared")
        if not m:
            raise Fail(f"{sid} has no /shared mount")
        return m["id"]

    a = _node_shared_sandbox(ctx, v)
    b = _node_shared_sandbox(ctx, v)
    ma, mb = mount_id(a), mount_id(b)
    for who, sid in (("A", a), ("B", b)):
        if gsha(ctx, sid, "/shared/seed.bin") != want:
            bad.append(f"{who} does not read the volume's file through its node mount")
    for who, sid, mid, other in (("B", b, mb, a), ("A", a, ma, None)):
        code, r, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/volumes/{mid}", timeout=90)
        if code not in (200, 202):
            bad.append(f"detach {who} -> {code} {str(r)[:100]}")
            continue
        g.until(lambda: ctx.req("GET", f"/v1/sandboxes/{sid}/volumes/{mid}", retry_503=False)[0] == 404, 90, 2, f"{who}'s mount gone")
        if other and gsha(ctx, other, "/shared/seed.bin") != want:
            bad.append(f"A lost its node mount when {who} detached")
    # The last detach closes the replica, with a final commit on its host. A node request while
    # it closes runs private (replica_closing on that host, replica_elsewhere on another): the
    # documented fallback. Once it has closed, a node mount opens a new replica.
    t0, c, tries = clock(), None, []
    while c is None:
        sid, _ = ctx.create(volumes={"/shared": {"volume": v, "share": "node", "share_fallback": "private"}})
        m = mount_of(ctx, sid, "/shared") or {}
        why = m.get("share_fallback_reason")
        if m.get("share_effective") == "node":
            c = sid
        elif why in _REPLICA_CLOSING and clock() - t0 < 120:
            tries.append(why)
            ctx.delete(sid)
            time.sleep(5)
        else:
            bad.append(f"a node mount {clock() - t0:.0f} s after the last detach ran {m.get('share_effective')!r} ({why!r}; before: {tries})")
            raise_bad(bad)
    wait_mounted(ctx, c, mount_id(c))
    ctx.time("node_mount_after_last_detach", (clock() - t0) * 1000)
    ctx.metric("node_mount_after_last_detach_fallbacks", len(tries))
    if gsha(ctx, c, "/shared/seed.bin") != want:
        bad.append("the third sandbox does not read the volume's file")
    raise_bad(bad)


# A node-share create that lands where the volume's replica cannot serve it runs private
# (share_fallback_reason replica_elsewhere, replica_host_full or draining): create has no host
# pin, so such a sandbox is deleted and made again, NODE_PLACE_TRIES times at most.
NODE_PLACE_TRIES = 4
_NODE_PLACEMENT = ("replica_elsewhere", "replica_host_full", "draining")


def _node_shared_sandbox(ctx, v):
    """A sandbox whose /shared mount of v is node-shared. It never skips: a reason that is not
    placement (flag_off: node sharing is off for the org) fails at once naming it, and placement
    that never works fails with where each try landed."""
    landed = []
    for _ in range(NODE_PLACE_TRIES):
        sid, _ = ctx.create(volumes={"/shared": {"volume": v, "share": "node", "share_fallback": "private"}})
        m = mount_of(ctx, sid, "/shared")
        if not m:
            raise Fail(f"{sid} has no /shared mount")
        if m.get("share_effective") == "node":
            wait_mounted(ctx, sid, m["id"])
            return sid
        why = m.get("share_fallback_reason")
        if why not in _NODE_PLACEMENT:
            raise Fail(f"precondition missing on {ctx.t.name}: a node share of {v} runs {m.get('share_effective')!r} "
                       f"(share_fallback_reason {why!r}); the lane's org needs node sharing on")
        landed.append(f"{m.get('host_id') or '?'}:{why}")
        ctx.delete(sid)
    raise Fail(f"precondition missing on {ctx.t.name}: {NODE_PLACE_TRIES} node-share creates of {v} all ran private ({landed})")


def _node_share_publish(ctx, v):
    sids = [_node_shared_sandbox(ctx, v) for _ in range(3)]
    stamp = uuid.uuid4().hex.encode()
    ctx.exec(sids[0], f"printf %s {stamp.decode()} > /shared/publish.txt")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {}, timeout=90)
    ctx.time("node_share_publish", (clock() - t0) * 1000)
    if code != 200 or not isinstance(b, dict) or not b.get("commit_id"):
        raise Fail(f"publish of a node-shared volume -> {code}: {str(b)[:240]}")
    commits = b.get("commits") or []
    bad = []
    if not commits:
        bad.append(f"no commit for {len(sids)} sandboxes: {str(b)[:240]}")
    if any(not c.get("replica_id") or not c.get("host_id") or c.get("mount_id") for c in commits):
        bad.append(f"an entry is not a replica's: {str(commits)[:240]}")
    hosts = [c.get("host_id") for c in commits]
    if len(set(hosts)) != len(hosts):
        bad.append(f"a host's replica was committed twice: {hosts}")
    ctx.metric("node_share_publish_commits", len(commits))
    got = get(ctx, v, "/publish.txt", at=b["commit_id"])
    if got[0] != 200 or got[1] != stamp:
        bad.append(f"the file written before the publish reads {got[0]} {got[1][:60]!r} at {b['commit_id']}")
    raise_bad(bad)


@check("volume.deep.head_move_syncs_every_mount", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def head_move_syncs_every_mount(ctx):
    """A drive volume mounted read/write in several sandboxes: a file written through the files API
    (a head move, with no writer mount of its own) shows in every mount on its own, with no pull,
    within 90 s. The head move's volume.sync commands go in one statement for all of them
    (vol/driveSync.ts queueSyncs); the statement count is asserted by driveSyncBatched.int.test.ts,
    this is what a caller sees."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("headsync", sync_mode="drive")
            boxes = []
            for _ in range(4):
                sid, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
                m = mount_of(ctx, sid, "/data")
                if not m:
                    raise Fail(f"no /data mount on {sid}")
                wait_mounted(ctx, sid, m["id"])
                boxes.append(sid)
            token = uuid.uuid4().hex.encode()
            t0 = clock()
            must_put(ctx, v, "/headsync.txt", token)
            waiting = set(boxes)
            while waiting:
                for sid in list(waiting):
                    out, rc, _ = ctx.exec(sid, "cat /data/headsync.txt 2>/dev/null", check_rc=False)
                    if rc == 0 and out.strip().encode() == token:
                        waiting.discard(sid)
                if waiting and clock() - t0 > 90:
                    raise Fail(f"{len(waiting)} of {len(boxes)} mounts never showed the head's new file in 90 s: {sorted(waiting)}")
                if waiting:
                    time.sleep(1)
            ctx.metric("head_move_last_mount_s", round(clock() - t0, 1))
        finally:
            vols.cleanup()


@check("volume.deep.override_size_class_1tib", "volume", kind="correctness", cost="heavy")
def override_size_class_1tib(ctx):
    """An org override raises the per-volume size to the 1024 GiB class (PATCH
    /internal/admin/org-overrides/:org): on a tier whose ceiling is below 1 TiB (its stored budget is
    derived from count x size, config.ts patchOrgOverride) it is refused without its own stored budget,
    while a tier that already reaches 1 TiB names its budget and takes it without one; past 1 TiB a size that is not a class is refused, and with a budget it lands; GET /v1/volumes/limits then
    reports 1 TiB per volume, a new volume's size_limit_bytes is a size class within that ceiling
    and the guest mounts a filesystem of that size, and a file written there commits and reads
    back. The org's override is put back as it was. Needs the
    target's admin token (skipped without one)."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no admin token for this target")
    org = ctx.req("GET", "/v1/me")[1].get("orgId")
    detail = admin_req(ctx, "GET", f"/internal/admin/orgs/{g.q(org)}/volume-limits")
    if not isinstance(detail, dict) or "effective" not in detail:
        raise Fail(f"volume-limits -> {str(detail)[:200]}")
    fields = ("volMaxGiB", "volMaxStoredGiB")
    was = {f: (detail.get("override") or {}).get(f) for f in fields}
    # The org's budget now, written explicitly (0 = unlimited): the check raises the size, never the budget.
    stored = detail["effective"].get("volMaxStoredGiB") or 0

    def patch(body):
        r = admin_req(ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body)
        return isinstance(r, dict) and r.get("ok") is True, r

    with _VOL:
        vols = Vols(ctx)
        try:
            bad = []
            ok, r = patch({"set": {"volMaxGiB": 1024}, "unset": ["volMaxStoredGiB"]})
            tier_gib = int((detail.get("tier_defaults") or {}).get("volMaxGiB") or 0)
            if tier_gib < 1024 and ok:
                bad.append(f"volMaxGiB 1024 without a stored budget was accepted on tier {detail.get('tier')} "
                           f"(ceiling {tier_gib} GiB): {str(r)[:160]}")
            elif tier_gib >= 1024 and not ok:
                bad.append(f"volMaxGiB 1024 on tier {detail.get('tier')}, whose own ceiling it is, was refused: {str(r)[:160]}")
            ok, r = patch({"set": {"volMaxGiB": 2000, "volMaxStoredGiB": stored}})
            if ok:
                bad.append(f"volMaxGiB 2000, past the largest class, was accepted: {str(r)[:160]}")
            ok, r = patch({"set": {"volMaxStoredGiB": stored, "volMaxGiB": 1024}})
            if not ok:
                raise Fail(f"volMaxGiB 1024 with a stored budget -> {str(r)[:200]}")
            _, lim, _ = ctx.req("GET", "/v1/volumes/limits")
            if int(lim.get("max_bytes_per_volume") or 0) != 1024 << 30:
                bad.append(f"limits report {lim.get('max_bytes_per_volume')} bytes per volume, not 1 TiB")
            # The 1024 GiB empty image may still be building on this object store: a create 503s until it is.
            end = time.time() + 300
            while True:
                try:
                    v, made = vols.make("tib")
                    break
                except Fail as e:
                    if "503" not in str(e) or time.time() > end:
                        raise
                    time.sleep(10)
            # A new volume may start below the ceiling and grow on demand, so its own size is the
            # measure: a size class, at most the org's ceiling, and what the guest mounts.
            limit = int(made.get("size_limit_bytes") or 0)
            if limit not in [c << 30 for c in (10, 50, 100, 250, 500, 1024)] or limit > 1024 << 30:
                bad.append(f"the new volume's size_limit_bytes {limit} is not a size class within the 1024 GiB ceiling")
            sid, _ = ctx.create(volumes={"/data": {"volume": v}})
            # statfs leaves out ext4's metadata (inode tables are 1/64 of the disk at -i 16384, plus
            # the journal), so it reads 96-99% of the device: 1007 GiB at 1024, 97.9 GiB at 100.
            size = int(ctx.exec(sid, "df -B1 --output=size /data | tail -1")[0].strip() or 0)
            ctx.metric("new_volume_statfs_gib", round(size / (1 << 30), 1))
            if not limit * 95 // 100 <= size <= limit:
                bad.append(f"the mounted volume is {size} bytes, not its size_limit_bytes {limit} less ext4's metadata")
            ctx.exec(sid, "head -c 8388608 /dev/urandom > /data/tib.bin && sha256sum /data/tib.bin > /root/tib.sum && sync")
            want = ctx.exec(sid, "cut -d' ' -f1 /root/tib.sum")[0].strip()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=120)
            if code != 200:
                bad.append(f"commit -> {code}: {str(b)[:160]}")
            elif hashlib.sha256(get(ctx, v, "/tib.bin")[1]).hexdigest() != want:
                bad.append("the file written on the 1 TiB volume did not read back")
            raise_bad(bad)
        finally:
            vols.cleanup()
            back = {"set": {f: x for f, x in was.items() if x is not None},
                    "unset": [f for f, x in was.items() if x is None]}
            if not back["set"]:
                back.pop("set")
            ok, r = patch(back)
            if not ok:
                ctx.note(f"the org override could not be put back ({str(r)[:160]}): {was}")


@check("volume.deep.shared_volume_default_live_files_and_mounts", "volume", needs=("fleet",))
def shared_volume_default(ctx):
    """A create with no type makes a shared volume, never a block one (vol/sharedfs.ts parseFsType;
    503 sharedfs_unavailable where no host serves them, a skip here); "type": "sharedfs" with a
    sync_mode is refused. Its files API writes live (a
    stamp, no commit): write, read, stat, list, If-Match, move, delete (copy is block only). Two read/write mounts
    see each other's writes with no commit or pull. Commit and pull, on the volume or a mount, tag,
    restore and fork answer 422 sharedfs_unsupported, as does the upload protocol; an exclusive
    mount is refused."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            try:
                v, made = vols.make("shared", type=None)
            except Fail as e:
                if "sharedfs_unavailable" in str(e):
                    raise Skip(f"no host on {ctx.t.name} serves shared volumes: {e}")
                raise
            if made.get("type") != "sharedfs":
                raise Fail(f"a create with no type made a {made.get('type')} volume, not sharedfs")
            _shared_volume(ctx, v, tpl, vols)
        finally:
            vols.cleanup()


def _shared_volume(ctx, v, tpl, vols):
    bad = []
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or b.get("type") != "sharedfs":
        bad.append(f"GET the shared volume -> {code} type {(b or {}).get('type')}")
    code, b, _ = ctx.req("POST", "/v1/volumes", {"name": f"giga-sfs-git-{uuid.uuid4().hex[:8]}", "type": "sharedfs", "sync_mode": "git"},
                         retry_503=False)
    if code == 201:
        ctx.req("DELETE", f"/v1/volumes/{b.get('id')}?missing_ok=true")
    err_ok(bad, "a sharedfs create with a sync_mode", code, b, {400}, {"bad_request"})
    # Files API: live writes, no commits.
    data = os.urandom(MIB) + b"tail"
    code, w, h = put(ctx, v, "/data/bin.dat", data)
    if code != 201 or not isinstance(w, dict) or w.get("commit_id") is not None or not w.get("stamp"):
        raise Fail(f"PUT /data/bin.dat -> {code}: {str(w)[:160]}")
    code, body, gh = get(ctx, v, "/data/bin.dat")
    if code != 200 or body != data:
        bad.append(f"GET /data/bin.dat -> {code}, {len(body or b'')} bytes, not what was written")
    code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/files/stat?path={g.q('/data/bin.dat')}")
    if code != 200 or int((st or {}).get("size") or -1) != len(data):
        bad.append(f"stat /data/bin.dat -> {code} {str(st)[:120]}")
    code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/data")
    names = {e.get("name") or (e.get("path") or "").rsplit("/", 1)[-1] for e in (ls or {}).get("entries") or (ls or {}).get("files") or []}
    if code != 200 or "bin.dat" not in names:
        bad.append(f"list /data -> {code} {str(ls)[:160]}")
    # If-Match: the first write's ETag is stale once the file is written again.
    first = next((x for k, x in (h or {}).items() if k.lower() == "etag"), None) or w.get("version")
    code, w2, _ = put(ctx, v, "/data/bin.dat", data)
    if code != 201 or not first or (w2 or {}).get("version") == first.strip('"'):
        bad.append(f"a second write -> {code} {str(w2)[:120]}, version unchanged or no ETag on the first ({first!r})")
    else:
        code, r, _ = put(ctx, v, "/data/bin.dat", b"stale", if_match=first if first.startswith('"') else f'"{first}"')
        err_ok(bad, "PUT with a stale If-Match", code, r, {412}, {"precondition_failed"})
    # Copy is block only (api/volumes.ts SHAREDFS_BLOCK_ONLY); move and delete are not.
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/files/copy", {"src": "/data/bin.dat", "dst": "/copy/bin.dat"}, retry_503=False)
    err_ok(bad, "a copy on a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    put(ctx, v, "/tmp/m.bin", data)
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/files/move", {"src": "/tmp/m.bin", "dst": "/moved/bin.dat"})
    if code not in (200, 201) or get(ctx, v, "/moved/bin.dat")[1] != data or get(ctx, v, "/tmp/m.bin")[0] != 404:
        bad.append(f"move -> {code} {str(r)[:120]}, or the files are not where a move leaves them")
    code, r, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path={g.q('/moved')}&recursive=true")
    if code not in (200, 204) or get(ctx, v, "/moved/bin.dat")[0] != 404:
        bad.append(f"delete /moved -> {code} {str(r)[:120]}")
    plan = {"path": "/up.bin", "size": 4 * MIB, "blocks": [hashlib.sha256(b"x").hexdigest()]}
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", plan, retry_503=False)
    err_ok(bad, "an upload plan on a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {}, retry_503=False)
    err_ok(bad, "a volume commit on a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    for what, m, path, body in (("a tag", "PUT", "/tags/t1", {}), ("a restore", "POST", "/restore", {"to": "head"}),
                                ("a fork", "POST", "/fork", {"name": f"giga-sfs-fork-{uuid.uuid4().hex[:8]}"})):
        code, r, _ = ctx.req(m, f"/v1/volumes/{v}{path}", body, retry_503=False)
        if code == 201 and m == "POST" and path == "/fork":
            vols.names.append((r or {}).get("id") or body["name"])
        err_ok(bad, f"{what} of a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    # Two read/write mounts: each sees the other's writes, and the files API sees both, with no commit.
    a, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    b, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
    ma, mb = mount_of(ctx, a, "/data"), mount_of(ctx, b, "/data")
    if not ma or not mb:
        raise Fail(f"mounts at create: A {ma}, B {mb}")
    wait_mounted(ctx, a, ma["id"])
    wait_mounted(ctx, b, mb["id"])
    if gsha(ctx, a, "/data/data/bin.dat") != sha(data):
        bad.append("A does not see the files-API write at /data/data/bin.dat")
    ctx.exec(a, "echo from-a > /data/a.txt")
    ctx.exec(b, "echo from-b > /data/b.txt")
    seen = {}

    def both():
        seen["a"] = ctx.exec(a, "cat /data/b.txt 2>/dev/null", check_rc=False)[0].strip()
        seen["b"] = ctx.exec(b, "cat /data/a.txt 2>/dev/null", check_rc=False)[0].strip()
        return seen["a"] == "from-b" and seen["b"] == "from-a"
    try:
        g.until(both, 30, 1, "each mount seeing the other's write")
    except Fail:
        bad.append(f"after 30 s A reads b.txt {seen.get('a')!r}, B reads a.txt {seen.get('b')!r}: writes are not live across mounts")
    if get(ctx, v, "/a.txt")[1] != b"from-a\n" or get(ctx, v, "/b.txt")[1] != b"from-b\n":
        bad.append("the files API does not see both mounts' writes")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{a}/volumes/{ma['id']}/commit", {}, retry_503=False)
    err_ok(bad, "a mount commit on a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{b}/volumes/{mb['id']}/pull", {}, retry_503=False)
    err_ok(bad, "a mount pull on a shared volume", code, r, {422}, {"sharedfs_unsupported"})
    c, _ = ctx.create(template=tpl)
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{c}/volumes/_", {"volume": v, "mount_path": "/x", "exclusive": True}, retry_503=False)
    err_ok(bad, "an exclusive mount of a shared volume", code, r, {400}, {"bad_request"})
    raise_bad(bad)
