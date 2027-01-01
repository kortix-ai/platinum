"""Files API (verify/feature-matrix-e2e.sh files; e2e-deep.sh F 23-27; e2e-30 14).

Paths live under /root: the guest's /tmp may be a tmpfs, which a disk snapshot
cannot carry (e2e-deep's lesson)."""
from __future__ import annotations

import hashlib
import json
import os

import gutil as g
from core import Fail, check, clock


@check("files.write_read_list_stat_delete", "files")
def crud(ctx):
    """PUT/GET round-trip, mkdir+list, stat, grep and DELETE (feature-matrix, e2e-30 14)."""
    sid, _ = ctx.create()
    g.put_file(ctx, sid, "/root/fm.txt", b"file-content-1")
    _, body = g.get_file(ctx, sid, "/root/fm.txt")
    if body != b"file-content-1":
        raise Fail(f"read back {body[:40]!r}")
    code, _, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/files/mkdir?path=/root/dirA", {})
    if code not in (200, 201, 204):
        raise Fail(f"mkdir -> {code}")
    code, lst, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/files/list?path=/root")
    if code != 200 or "dirA" not in str(lst) or "fm.txt" not in str(lst):
        raise Fail(f"list -> {code}, missing dirA/fm.txt: {str(lst)[:160]}")
    code, st, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/files/stat?path=/root/fm.txt")
    if code != 200 or "size" not in str(st):
        raise Fail(f"stat -> {code}: {str(st)[:160]}")
    code, gr, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/files/grep?path=/root&pattern=file-content")
    if code != 200 or "fm.txt" not in str(gr):
        raise Fail(f"grep -> {code}: {str(gr)[:160]}")
    code, _ = g.raw(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path=/root/fm.txt")
    if code not in (200, 204):
        raise Fail(f"DELETE file -> {code}")
    code, _ = g.get_file(ctx, sid, "/root/fm.txt", expect=None)
    if code != 404:
        raise Fail(f"GET after DELETE -> {code}, wanted 404")


@check("files.binary_10mib_roundtrip", "files")
def binary_roundtrip(ctx):
    """10 MiB of random bytes PUT then GET come back byte-identical (e2e-deep 23)."""
    import time
    sid, _ = ctx.create()
    data = os.urandom(10 * 1024 * 1024)
    t0 = clock()
    g.put_file(ctx, sid, "/root/big.bin", data, timeout=300)
    ctx.time("put_10mib", (clock() - t0) * 1000)
    t0 = clock()
    _, back = g.get_file(ctx, sid, "/root/big.bin", timeout=300)
    ctx.time("get_10mib", (clock() - t0) * 1000)
    if hashlib.sha256(back).hexdigest() != hashlib.sha256(data).hexdigest():
        raise Fail(f"10 MiB round-trip changed bytes (got {len(back)} bytes)")
    out = ctx.exec(sid, "sha256sum /root/big.bin | cut -c1-64")[0].strip()
    if out != hashlib.sha256(data).hexdigest():
        raise Fail("the guest's copy differs from what was uploaded")


@check("files.missing_and_nul_paths", "files")
def missing_and_nul(ctx):
    """A missing file is a 404; a NUL in the path is refused (400|404), never a 500 (e2e-deep 25, 27)."""
    sid, _ = ctx.create()
    code, _ = g.get_file(ctx, sid, f"/root/giga-missing-{ctx.run_id}.txt", expect=None)
    if code != 404:
        raise Fail(f"missing file -> {code}, wanted 404")
    code, _ = g.raw(ctx, "GET", f"/v1/sandboxes/{sid}/files?path=/tmp/x%00y")
    if code not in (400, 404):
        raise Fail(f"NUL in path -> {code}, wanted 400|404")


@check("files.dotdot_stays_in_guest", "files")
def dotdot(ctx):
    """'..' resolves inside the guest (the guest is the boundary): /root/../etc/hostname
    is the guest's /etc/hostname, and no request escapes to the host or 500s."""
    sid, _ = ctx.create()
    c1, a = g.get_file(ctx, sid, "/etc/hostname", expect=None)
    c2, b = g.get_file(ctx, sid, "/root/../etc/hostname", expect=None)
    if c2 >= 500:
        raise Fail(f"'..' path -> {c2}")
    if c1 == 200 and c2 == 200 and a != b:
        raise Fail(f"/root/../etc/hostname ({b[:30]!r}) differs from /etc/hostname ({a[:30]!r})")
    guest = ctx.exec(sid, "cat /etc/hostname", check_rc=False)[0].strip().encode()
    if c2 == 200 and b.strip() != guest:
        raise Fail("'..' read returned something other than the guest's own file")


@check("files.stream_put_writes_while_uploading", "files")
def stream_put(ctx):
    """PUT /files?stream=true (the SDKs' parts of a large files.write): the guest writes the bytes while they
    arrive, the answer says `streamed: true`, and the file is byte-identical; a plain PUT is not streamed."""
    sid, _ = ctx.create()
    data = os.urandom(8 * 1024 * 1024)
    path = "/root/.pt-part-giga-0"
    t0 = clock()
    code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(path)}&stream=true", data=data,
                       headers={"Content-Type": "application/octet-stream"}, timeout=300)
    ctx.time("put_stream_8mib", (clock() - t0) * 1000)
    if code != 200:
        raise Fail(f"PUT ?stream=true -> {code}: {body[:160]!r}")
    out = json.loads(body or b"{}")
    if out.get("streamed") is not True or out.get("size") != len(data):
        raise Fail(f"PUT ?stream=true answered {out!r}, wanted streamed: true and size {len(data)}")
    got = ctx.exec(sid, f"sha256sum {path} | cut -c1-64")[0].strip()
    if got != hashlib.sha256(data).hexdigest():
        raise Fail("the streamed file differs from what was uploaded")
    t0 = clock()
    code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q('/root/plain.bin')}", data=data,
                       headers={"Content-Type": "application/octet-stream"}, timeout=300)
    ctx.time("put_plain_8mib", (clock() - t0) * 1000)
    if code != 200 or "streamed" in json.loads(body or b"{}"):
        raise Fail(f"plain PUT -> {code}: {body[:160]!r} (a plain write is never streamed)")


@check("files.atomic_replace", "files")
def atomic(ctx):
    """PUT /files/atomic replaces a file whole; a reader never sees a mix."""
    sid, _ = ctx.create()
    g.put_file(ctx, sid, "/root/at.txt", b"old-version")
    code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files/atomic?path=/root/at.txt", data=b"new-version",
                       headers={"Content-Type": "application/octet-stream"})
    if code not in (200, 201, 204):
        raise Fail(f"PUT /files/atomic -> {code}: {body[:120]!r}")
    _, back = g.get_file(ctx, sid, "/root/at.txt")
    if back != b"new-version":
        raise Fail(f"after atomic replace: {back[:40]!r}")
