"""A browser's large upload: a raw body over one guest write (16 MiB) goes into the guest in parts, joined at the end.

browsers.files_large_upload: a fresh restricted browser's first upload is 40 MB raw, the multi-part path
(apps/api/src/browsers/files.ts writeInParts and joinPartsCmd) into an uploads folder that does not exist yet
(#4243: that answered 502). It must answer 201 with the bytes' sha256; the guest's file must hash the same and
be listed, and no part may be left. Then a body that stops at half its declared length: the client closes the
connection, and within 30 s nothing of it is in the guest (no part, no file) and it is not listed. The parts
of a large raw upload go to the guest while its body still arrives (#4245), so a body that fails part way must
leave nothing. Measured: the 40 MB upload.
"""
import hashlib
import http.client
import os
import time
import urllib.parse

from core import Fail, check, clock
from checks_browsers import UPLOAD_DIR, _files_restricted, _record_browser_log, browsers_on, failure_metric

PARTS_DIR = "/var/lib/pt-browser-files/parts"
BIG_BYTES = 40_000_000
GONE_WAIT_S = 30


@check("browsers.files_large_upload", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_files_large_upload(ctx):
    """A fresh browser's first 40 MB upload arrives whole (201, same sha256 in the guest, listed, no part
    left); a 40 MB body that stops half way leaves no part and no file in the guest and is not listed."""
    with browsers_on(ctx), failure_metric(ctx):
        _large_upload(ctx)


def _guest(ctx, sid, name):
    """(parts left in the guest, whether the uploads folder holds `name`, the file's sha256 or '')."""
    out, _, _ = ctx.exec(sid, f"ls -A {PARTS_DIR} 2>/dev/null | wc -l; f={UPLOAD_DIR}/{name};"
                              " if [ -f \"$f\" ]; then echo yes; sha256sum \"$f\" | cut -c1-64; else echo no; echo; fi",
                         timeout_ms=60000, check_rc=False)
    lines = (str(out).strip().splitlines() + ["", "", ""])[:3]
    try:
        parts = int(lines[0].strip())
    except ValueError:
        raise Fail(f"could not read the guest's parts folder: {str(out)[:200]}")
    return parts, lines[1].strip() == "yes", lines[2].strip()


def _listed(ctx, bid):
    code, l, _ = ctx.req("GET", f"/v1/browsers/{bid}/uploads")
    if code != 200 or not isinstance(l, dict):
        raise Fail(f"GET uploads -> {code}: {str(l)[:200]}")
    return {f.get("name"): f for f in l.get("uploads", [])}


def _half_body(ctx, bid, name, data):
    """POST `data`'s length as Content-Length, send only its first half, then close the connection."""
    u = urllib.parse.urlsplit(ctx.t.api)
    conn = (http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection)(u.hostname, u.port, timeout=60)
    try:
        conn.putrequest("POST", f"{u.path.rstrip('/')}/v1/browsers/{bid}/uploads?name={name}")
        conn.putheader("Authorization", f"Bearer {ctx.t.key}")
        conn.putheader("User-Agent", "giga-eval/1")
        conn.putheader("Content-Type", "application/octet-stream")
        conn.putheader("Content-Length", str(len(data)))
        conn.endheaders()
        half, step = len(data) // 2, 1 << 20
        for i in range(0, half, step):
            conn.send(data[i:min(i + step, half)])
        time.sleep(1)
    finally:
        conn.close()


def _large_upload(ctx):
    bid, sid, _ = _files_restricted(ctx)
    try:
        tag = os.urandom(4).hex()
        name = f"giga-{tag}-big.bin"
        data = hashlib.shake_256(f"giga large upload {tag}".encode()).digest(BIG_BYTES)
        sha = hashlib.sha256(data).hexdigest()

        code, up, ms = ctx.req("POST", f"/v1/browsers/{bid}/uploads?name={name}", data=data,
                               headers={"Content-Type": "application/octet-stream"}, timeout=300, retry_503=False)
        ctx.time("upload_40mb", ms)
        if code != 201 or not isinstance(up, dict):
            raise Fail(f"a fresh browser's first 40 MB upload -> {code}: {str(up)[:200]}")
        if (up.get("path"), up.get("size"), up.get("sha256")) != (f"{UPLOAD_DIR}/{name}", BIG_BYTES, sha):
            raise Fail(f"the 40 MB upload answered {str(up)[:200]}, want path {UPLOAD_DIR}/{name}, size {BIG_BYTES}, sha256 {sha[:12]}…")
        parts, there, guest_sha = _guest(ctx, sid, name)
        if not there or guest_sha != sha:
            raise Fail(f"the guest's file: present {there}, sha256 {guest_sha[:12] or 'none'}…, want {sha[:12]}…")
        if parts:
            raise Fail(f"{parts} part(s) left in {PARTS_DIR} after a 40 MB upload answered 201")
        if (_listed(ctx, bid).get(name) or {}).get("size") != BIG_BYTES:
            raise Fail(f"the 40 MB upload is not listed with its size: {str(_listed(ctx, bid).get(name))[:160]}")
        ctx.metric("large_upload_exact", True)

        # A body that stops half way: the API has already sent parts of it into the guest.
        cut = f"giga-{tag}-cut.bin"
        t0 = clock()
        _half_body(ctx, bid, cut, data)
        state = None
        while clock() - t0 < GONE_WAIT_S:
            parts, there, _ = _guest(ctx, sid, cut)
            state = (parts, there, cut in _listed(ctx, bid))
            if state == (0, False, False):
                break
            time.sleep(1)
        if state != (0, False, False):
            raise Fail(f"{GONE_WAIT_S} s after a 40 MB body stopped half way: {state[0]} part(s) left, file in the guest {state[1]}, listed {state[2]}")
        ctx.metric("cut_body_left_nothing", True)

        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}/uploads/{name}")
        if code != 200 or (b or {}).get("deleted") is not True:
            raise Fail(f"DELETE the 40 MB upload -> {code}: {str(b)[:160]}")
    except Fail:
        _record_browser_log(ctx, sid)
        raise
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
