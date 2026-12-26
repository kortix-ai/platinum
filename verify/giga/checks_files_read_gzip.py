"""GET /files answered gzip-encoded for an org with filesReadGzip (filesReadGzipEnabled,
limits.org_overrides[org].filesReadGzip; flags.files_read_gzip, default off).

With the setting on, a read whose Accept-Encoding takes gzip is sent as one gzip member that the host
agent coded with Huffman only (vsockrpc_gzip.go) and the control plane passed through undecoded: the
answer carries Content-Encoding: gzip and Vary: Accept-Encoding, and no Content-Length. What a user must
see is unchanged: the decoded bytes are the bytes written, and x-total-bytes / x-pt-eof are the plain
answer's. A read that does not take gzip is answered plain.

The check writes 64 MiB of base64 text (the files benchmark's payload) with one PUT, reads it back in
16 MiB offset/limit windows taking gzip, then reads one window plain, and asserts the bytes, the
headers, the wire size and a throughput floor for both directions.

Driven on org B (meta.other_key_file) with the operator key (meta.admin_key_file), so org A's checks
never see the setting change; org B's previous value is put back. Skips without both keys.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import time
import zlib

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
MiB = 1024 * 1024
BODY = 64 * MiB
WINDOW = 16 * MiB
# A floor, not a target: a read or write of 64 MiB under it is stalling per chunk, not network-bound.
FLOOR_MBPS = 10.0
# Huffman coding packs base64 into ~0.752 of its size; over this the payload was not encoded.
MAX_WIRE_RATIO = 0.8


def _key(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    p = ctx.t.meta.get(meta_key)
    if not k and p and os.path.exists(os.path.expanduser(p)):
        with open(os.path.expanduser(p)) as f:
            k = f.read().strip()
    return k or None


def _as(ctx, key, method, path, body=None, data=None, timeout=180, headers=None, response_headers=None):
    h = {"Authorization": f"Bearer {key}", **(headers or {})}
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    return g.raw(ctx, method, path, data=data, auth=False, timeout=timeout, headers=h, response_headers=response_headers)


@check("files.read_gzip", "files", kind="correctness", cost="heavy", needs=("fleet",))
def read_gzip(ctx):
    """With filesReadGzip on, a 64 MiB base64 file written with one PUT reads back in 16 MiB windows as
    gzip (Content-Encoding: gzip, x-pt-content-length, Vary: Accept-Encoding, wire <= 0.8 of the bytes) that decodes byte for
    byte, a window read without gzip is plain, and the write and the read each move >= 10 MB/s."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, b = _as(ctx, kb, "GET", "/v1/me")
    org = (g.jbody(b) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"filesReadGzip": True}})
    res = g.jbody(b) or {}
    if code != 200:
        raise Fail(f"PATCH org-overrides filesReadGzip -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("filesReadGzip")
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        row = g.jbody(b) or {}
        sid = row.get("id")
        if code not in (200, 201) or not sid or row.get("state") != "running":
            raise Fail(f"create as org B -> {code} {row.get('state')}: {str(row)[:200]}")
        path = "/tmp/giga-read-gzip/f.txt"
        base = f"/v1/sandboxes/{sid}/files?path=" + g.q(path)
        data = base64.b64encode(os.urandom(BODY * 3 // 4 + 3))[:BODY]

        t0 = time.perf_counter()
        code, b = _as(ctx, kb, "PUT", base, data=data, headers={"Content-Type": "application/octet-stream"})
        write_s = time.perf_counter() - t0
        if code != 200:
            raise Fail(f"PUT {BODY} bytes -> {code}: {b[:200]!r}")
        write_mbps = BODY / 1e6 / write_s
        ctx.metric("write_64mib_MBps", round(write_mbps, 1))

        got, wire = [], 0
        t0 = time.perf_counter()
        for off in range(0, BODY, WINDOW):
            hdrs = {}
            code, b = _as(ctx, kb, "GET", f"{base}&offset={off}&limit={WINDOW}",
                          headers={"Accept-Encoding": "gzip"}, response_headers=hdrs)
            if code != 206:
                raise Fail(f"GET window {off} taking gzip -> {code}: {b[:200]!r}")
            if hdrs.get("content-encoding") != "gzip":
                raise Fail(f"window {off}: content-encoding {hdrs.get('content-encoding')!r}, wanted gzip with filesReadGzip on")
            if "content-length" in hdrs or "accept-encoding" not in hdrs.get("vary", "").lower() \
                    or hdrs.get("x-pt-content-length") != str(WINDOW):
                raise Fail(f"window {off}: content-length {hdrs.get('content-length')!r}, vary {hdrs.get('vary')!r}, "
                           f"x-pt-content-length {hdrs.get('x-pt-content-length')!r} (wanted none, accept-encoding, {WINDOW})")
            want_eof = "true" if off + WINDOW >= BODY else "false"
            if hdrs.get("x-total-bytes") != str(BODY) or hdrs.get("x-pt-eof") != want_eof:
                raise Fail(f"window {off}: x-total-bytes {hdrs.get('x-total-bytes')!r}, x-pt-eof {hdrs.get('x-pt-eof')!r}")
            wire += len(b)
            try:
                got.append(zlib.decompress(b, 16 + zlib.MAX_WBITS))
            except zlib.error as e:
                raise Fail(f"window {off}: the gzip body does not decode: {e}")
        read_s = time.perf_counter() - t0
        back = b"".join(got)
        if hashlib.sha256(back).digest() != hashlib.sha256(data).digest():
            raise Fail(f"decoded {len(back)} bytes that differ from the {BODY} written")
        read_mbps = BODY / 1e6 / read_s
        ratio = wire / BODY
        ctx.metric("read_64mib_gzip_MBps", round(read_mbps, 1))
        ctx.metric("read_wire_ratio", round(ratio, 3))
        if ratio > MAX_WIRE_RATIO:
            raise Fail(f"the gzip windows took {ratio:.3f} of the bytes on the wire, wanted <= {MAX_WIRE_RATIO}")

        hdrs = {}
        code, b = _as(ctx, kb, "GET", f"{base}&offset={WINDOW}&limit={WINDOW}",
                      headers={"Accept-Encoding": "identity"}, response_headers=hdrs)
        # Behind a proxy that asks the origin for gzip on every request (Cloudflare), the proxy decodes
        # this one and sends it chunked: the length is then the decoded one, not a Content-Length.
        if code != 206 or "content-encoding" in hdrs or hdrs.get("content-length", str(WINDOW)) != str(WINDOW):
            raise Fail(f"a window not taking gzip -> {code}, content-encoding {hdrs.get('content-encoding')!r}, "
                       f"content-length {hdrs.get('content-length')!r}: wanted the plain answer")
        if b != data[WINDOW:2 * WINDOW]:
            raise Fail("the plain window's bytes differ from the bytes written")

        if write_mbps < FLOOR_MBPS or read_mbps < FLOOR_MBPS:
            raise Fail(f"64 MiB write {write_mbps:.1f} MB/s, gzip read {read_mbps:.1f} MB/s: wanted >= {FLOOR_MBPS} each")
        code, b = _as(ctx, kb, "DELETE", base)
        if code != 200:
            raise Fail(f"DELETE -> {code}: {b[:200]!r}")
    finally:
        if sid:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"filesReadGzip": old}} if isinstance(old, bool) else {"unset": ["filesReadGzip"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
