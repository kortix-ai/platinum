"""Files in depth, on every surface: native /v1/sandboxes/{id}/files*, the toolbox
/toolbox/{id}/files* and its Daytona twin /api/daytona/toolbox/{id}/files*.

Each operation gets its response contract, its error contract (bad input -> 4xx with a
machine code, unknown sandbox -> 404, never 500), its boundaries (empty, binary, unicode,
spaces, shell metacharacters, symlinks, size caps from docs/filesystem.md) and, where it
matters, persistence across stop->start and fork, concurrency, and parity between the
native and compat surfaces. Paths live under /root (/tmp may be a tmpfs).

Every request goes through _http, which records it in ctx.calls so `giga.py coverage`
sees raw-body and multipart calls too (gutil.raw does not record).
"""
from __future__ import annotations

import hashlib
import json
import os
import queue
import threading
import time
import urllib.error
import urllib.request
import uuid

import core
import gutil as g
from core import Fail, Skip, check, clock

OCTET = {"Content-Type": "application/octet-stream"}
MIB = 1024 * 1024
UPLOAD_CAP = 16 * MIB            # the self-hosted default write cap is this less 4 KiB of header room;
                                 # a deployment may raise it (prod: 128 MiB less 4 KiB, #1067). See _put_cap.
DOWNLOAD_CAP = 256 * MIB         # GET /files is 256 MiB per request


# ---------------------------------------------------------------- plumbing
class FileRequestFailure(Fail):
    """Typed request evidence, not a claim that the file's bytes were lost."""

    def __init__(self, message, status=0, kind="transport", error_type=""):
        super().__init__(message)
        self.http_status = status
        self.request_error_kind = kind
        self.request_error_type = error_type



def _http(ctx, method, path, data=None, headers=None, timeout=60, auth=True, js=None,
          attempts=5, raise_transport=False, *, _observe=None, _guard=None, _on_dispatch=None):
    """(status, body bytes, lower-cased headers, ms), recorded for coverage.
    Default retries preserve existing clients; single-attempt correctness oracles
    can opt into typed transport failures without fabricating response headers.
    _observe receives exact monotonic I/O intervals, excluding admission/oracle work.
    _on_dispatch notifies immediately before HTTP I/O, after bounded admission."""
    if js is not None:
        data = json.dumps(js).encode()
        headers = {"Content-Type": "application/json", **(headers or {})}
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if auth:
        h["Authorization"] = f"Bearer {ctx.t.key}"
    for attempt in range(attempts):
        transport_reason = None
        req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
        t0 = clock()
        attempt_timeout = core.request_timeout(ctx, method, timeout, guard=_guard)
        if _on_dispatch is not None:
            notify_started = time.monotonic()
            _on_dispatch()
            guard = _guard if _guard is not None else core.request_guard(ctx)
            if guard is not None:
                guard.check()
            attempt_timeout -= time.monotonic() - notify_started
            if attempt_timeout <= 0:
                raise TimeoutError("request deadline elapsed before dispatch")
        io_started = time.monotonic() if _observe is not None else None
        try:
            try:
                try:
                    response = urllib.request.urlopen(req, timeout=attempt_timeout)
                except urllib.error.HTTPError as e:
                    response = e
                with response as r:
                    code, body, hd = r.status, r.read(), {k.lower(): v for k, v in r.headers.items()}
            finally:
                io_ended = time.monotonic() if _observe is not None else None
        except Exception as e:  # noqa: BLE001 — a dropped connection is a result too
            if raise_transport:
                ctx.calls.append((method.upper(), path.split("?")[0], 0))
                reason = getattr(e, "reason", e)
                kind = "timeout" if isinstance(reason, TimeoutError) else "transport"
                raise FileRequestFailure(f"{method} {path.split('?')[0]}: {type(e).__name__}: {e}",
                                         kind=kind, error_type=type(reason).__name__) from e
            transport_reason = getattr(e, "reason", e)
            code, body, hd = 0, str(e).encode()[:300], {}
        finally:
            if _observe is not None:
                _observe({"start": io_started, "end": io_ended})
        ms = (clock() - t0) * 1000.0
        if code in (429, 503) and attempt + 1 < attempts:
            core.request_pause(ctx, 1.5 * (attempt + 1), guard=_guard)
            continue
        if attempt + 1 < attempts and _refused_before_read(method, data, transport_reason):
            core.request_pause(ctx, 1.5 * (attempt + 1), guard=_guard)
            continue
        break
    ctx.calls.append((method.upper(), path.split("?")[0], code))
    return code, body, hd, ms


def _refused_before_read(method, data, reason):
    """A PUT whose body send broke: the server answered (a limiter's 429) and closed before it read
    the body, so the client sees a broken pipe or a reset instead of the 429. Lane 2026-11-19: the
    16 MiB atomic upload of files.deep.atomic_writes got 429 in 205 ms from the CP while the org's
    parallel creates spent its write budget, and failed two PR heads as HTTP 0. The body never
    arrived whole, and the route writes only a complete, length-checked spool, so nothing was
    written: it is retried like the 429 it was. A PUT of the same bytes to the same path is
    idempotent either way."""
    return (method.upper() == "PUT" and data is not None
            and isinstance(reason, (BrokenPipeError, ConnectionResetError)))


def _j(body):
    return g.jbody(body)


def _fields(obj, spec, what):
    """Fail unless obj is a dict whose fields have the given types."""
    if not isinstance(obj, dict):
        raise Fail(f"{what}: not a JSON object: {str(obj)[:200]}")
    bad = [f"{k}({type(obj.get(k)).__name__})" for k, t in spec.items() if k not in obj or not isinstance(obj[k], t)]
    if bad:
        raise Fail(f"{what}: missing or mistyped {bad}: {str(obj)[:240]}")


def _refused(code, body, want, what):
    """A refusal must be the expected 4xx carrying a machine-readable code (native {error, code}
    or toolbox {statusCode, message, code}); a 500 or a bare string is a broken contract."""
    want = {want} if isinstance(want, int) else set(want)
    j = _j(body)
    if code not in want:
        raise Fail(f"{what}: HTTP {code}, wanted {sorted(want)}: {body[:200]!r}")
    if not isinstance(j, dict) or not isinstance(j.get("code"), str) or not j["code"]:
        raise Fail(f"{what}: HTTP {code} without a machine code: {body[:200]!r}")
    return j["code"]


def _sha(b):
    return hashlib.sha256(b).hexdigest()


def _mbps(nbytes, ms):
    return round(nbytes / MIB / max(ms / 1000.0, 1e-6), 1)


def _put(ctx, sid, path, data, mode=None, atomic=False, timeout=120, attempts=5, raise_transport=False,
         *, _observe=None, _guard=None, _on_dispatch=None):
    qs = f"?path={g.q(path)}" + (f"&mode={mode}" if mode else "")
    code, b, _, ms = _http(ctx, "PUT", f"/v1/sandboxes/{sid}/files{'/atomic' if atomic else ''}{qs}", data=data,
                           headers=OCTET, timeout=timeout, attempts=attempts, raise_transport=raise_transport,
                           _observe=_observe, _guard=_guard, _on_dispatch=_on_dispatch)
    if code != 200:
        raise FileRequestFailure(f"PUT {path} ({len(data)} B) -> HTTP {code}: {b[:200]!r}",
                                 status=code, kind="http" if code else "transport",
                                 error_type="HTTPError" if code else "")
    return _j(b), ms


def _get(ctx, sid, path, timeout=120, expect=200, extra="", attempts=5, raise_transport=False,
         *, _observe=None, _guard=None):
    code, b, hd, ms = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files?path={g.q(path)}{extra}",
                           timeout=timeout, attempts=attempts, raise_transport=raise_transport,
                           _observe=_observe, _guard=_guard)
    if expect is not None and code != expect:
        raise FileRequestFailure(f"GET {path}{extra} -> HTTP {code}, wanted {expect}: {b[:200]!r}",
                                 status=code, kind="http" if code else "transport",
                                 error_type="HTTPError" if code else "")
    return code, b, hd, ms


def _stat(ctx, sid, path):
    code, b, _, ms = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/stat?path={g.q(path)}")
    if code != 200:
        raise Fail(f"stat {path} -> HTTP {code}: {b[:200]!r}")
    j = _j(b)
    _fields(j, {"ok": bool, "size": int, "mode": int, "mtime": int}, f"stat {path}")
    return j, ms


def _list(ctx, sid, path):
    code, b, _, ms = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/list?path={g.q(path)}")
    if code != 200:
        raise Fail(f"list {path} -> HTTP {code}: {b[:200]!r}")
    j = _j(b)
    _fields(j, {"ok": bool, "entries": list}, f"list {path}")
    for e in j["entries"]:
        _fields(e, {"name": str, "size": int, "mode": int, "is_dir": bool}, f"list {path} entry")
    return {e["name"]: e for e in j["entries"]}, ms


def _guest_sha(ctx, sid, path):
    out, _, _ = ctx.exec(sid, f"sha256sum '{path}' | cut -c1-64")
    return out.strip()


def _box(ctx):
    """A sandbox from the target's newest-agent template: meta.proc_template when the default
    template's in-VM agent predates managed processes and atomic writes (dev's pt-base does)."""
    sid, _ = ctx.create(template=ctx.t.meta.get("proc_template") or None)
    ctx.wait_state(sid, {"running"}, timeout=240, step=0.5)
    return sid


def _surfaces(sid):
    return [("toolbox", f"/toolbox/{sid}"), ("daytona", f"/api/daytona/toolbox/{sid}")]


def _multipart(parts):
    """parts: [(name, filename or None, bytes)] -> (body, content-type)."""
    bnd = "giga" + uuid.uuid4().hex
    out = b""
    for name, fname, data in parts:
        disp = f'form-data; name="{name}"' + (f'; filename="{fname}"' if fname is not None else "")
        out += f"--{bnd}\r\nContent-Disposition: {disp}\r\n".encode()
        if fname is not None:
            out += b"Content-Type: application/octet-stream\r\n"
        out += b"\r\n" + data + b"\r\n"
    out += f"--{bnd}--\r\n".encode()
    return out, f"multipart/form-data; boundary={bnd}"


def _parse_multipart(body, ctype):
    """{filename: bytes} from a multipart/form-data response (bulk-download)."""
    bnd = None
    for piece in ctype.split(";"):
        piece = piece.strip()
        if piece.startswith("boundary="):
            bnd = piece[len("boundary="):].strip('"')
    if not bnd:
        raise Fail(f"bulk-download: no boundary in Content-Type {ctype!r}")
    out = {}
    for part in body.split(b"--" + bnd.encode())[1:]:
        if part.startswith(b"--"):
            break
        head, _, data = part.lstrip(b"\r\n").partition(b"\r\n\r\n")
        if data.endswith(b"\r\n"):
            data = data[:-2]
        fname = None
        for line in head.decode("utf-8", "replace").split("\r\n"):
            if line.lower().startswith("content-disposition") and 'filename="' in line:
                fname = line.split('filename="', 1)[1].rsplit('"', 1)[0]
        if fname is None:
            raise Fail(f"bulk-download part without a filename: {head[:160]!r}")
        out[fname] = data
    return out


# ---------------------------------------------------------------- native: contract

@check("files.deep.native_crud_contract", "files")
def native_crud_contract(ctx):
    """PUT (mode) -> GET (headers) -> stat -> range reads -> list (hidden, dirs) -> mkdir -p (mode)
    -> overwrite shrinks -> DELETE (non-empty 409, recurse, file) -> 404: every response's fields and types."""
    sid = _box(ctx)
    d = "/root/gdeep"
    j, ms = _put(ctx, sid, f"{d}/a.txt", b"hello world\nline2\n", mode="0640")
    ctx.time("native_put_small", ms)
    _fields(j, {"ok": bool, "size": int, "mode": str}, "PUT /files")
    if not j["ok"] or j["size"] != 18 or j["mode"] != "640":
        raise Fail(f"PUT reply {j}, wanted ok/size 18/mode 640")
    _, b, hd, ms = _get(ctx, sid, f"{d}/a.txt")
    ctx.time("native_get_small", ms)
    if b != b"hello world\nline2\n" or hd.get("content-length") != "18" or hd.get("x-pt-mode") != "640":
        raise Fail(f"GET -> {b[:40]!r} content-length={hd.get('content-length')} x-pt-mode={hd.get('x-pt-mode')}")
    st, ms = _stat(ctx, sid, f"{d}/a.txt")
    ctx.time("native_stat", ms)
    if st["size"] != 18 or st["mode"] & 0o777 != 0o640 or st["mtime"] <= 0:
        raise Fail(f"stat {st}, wanted size 18 mode 0640 and an mtime")
    # range reads: middle, tail (eof), past the end
    code, b, hd, _ = _get(ctx, sid, f"{d}/a.txt", expect=206, extra="&offset=6&limit=5")
    if b != b"world" or hd.get("x-total-bytes") != "18" or hd.get("x-pt-eof") != "false":
        raise Fail(f"range 6+5 -> {b!r} total={hd.get('x-total-bytes')} eof={hd.get('x-pt-eof')}")
    code, b, hd, _ = _get(ctx, sid, f"{d}/a.txt", expect=206, extra="&offset=12&limit=100")
    if b != b"line2\n" or hd.get("x-pt-eof") != "true":
        raise Fail(f"range 12+100 -> {b!r} eof={hd.get('x-pt-eof')}, wanted the tail and eof")
    code, b, hd, _ = _get(ctx, sid, f"{d}/a.txt", expect=None, extra="&offset=100&limit=10")
    if code not in (206, 416) or (code == 206 and b):
        raise Fail(f"range past EOF -> HTTP {code} {b[:60]!r}, wanted 206 empty or 416")
    # hidden files and directories in a listing; mkdir -p with a mode
    _put(ctx, sid, f"{d}/.hidden", b"h")
    code, b, _, ms = _http(ctx, "POST", f"/v1/sandboxes/{sid}/files/mkdir?path={g.q(d + '/x/y/z')}")
    ctx.time("native_mkdir", ms)
    if code != 200 or (_j(b) or {}).get("ok") is not True:
        raise Fail(f"mkdir -p x/y/z -> HTTP {code}: {b[:160]!r}")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/files/mkdir?path={g.q(d + '/m700')}&mode=0700")
    if code != 200:
        raise Fail(f"mkdir mode=0700 -> HTTP {code}: {b[:160]!r}")
    ents, ms = _list(ctx, sid, d)
    ctx.time("native_list", ms)
    want = {"a.txt", ".hidden", "x", "m700"}
    if not want <= set(ents):
        raise Fail(f"list {d} -> {sorted(ents)}, missing {sorted(want - set(ents))}")
    if not ents["x"]["is_dir"] or ents["a.txt"]["is_dir"] or ents["a.txt"]["size"] != 18:
        raise Fail(f"list types wrong: x={ents['x']} a.txt={ents['a.txt']}")
    if ents["m700"]["mode"] & 0o777 != 0o700:
        raise Fail(f"mkdir mode=0700 made {oct(ents['m700']['mode'] & 0o777)}")
    deep, _ = _list(ctx, sid, f"{d}/x/y")
    if "z" not in deep:
        raise Fail(f"mkdir -p did not create x/y/z: {sorted(deep)}")
    # recursive listing is find: every level shows up
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/find?path={g.q(d)}&pattern=*")
    found = set((_j(b) or {}).get("matches") or [])
    if code != 200 or not {f"{d}/x/y/z", f"{d}/.hidden", f"{d}/a.txt"} <= found:
        raise Fail(f"find * (recursive listing) -> HTTP {code}, {sorted(found)[:10]}")
    # an overwrite replaces the whole file (no stale tail)
    _put(ctx, sid, f"{d}/a.txt", b"x")
    _, b, _, _ = _get(ctx, sid, f"{d}/a.txt")
    if b != b"x":
        raise Fail(f"overwrite with 1 byte left {b[:40]!r}")
    # delete: non-empty dir needs recurse; then everything is gone
    code, b, _, _ = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/x')}")
    _refused(code, b, 409, "DELETE non-empty dir without recurse")
    code, b, _, ms = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/x')}&recurse=true")
    ctx.time("native_delete", ms)
    if code != 200 or (_j(b) or {}).get("ok") is not True:
        raise Fail(f"DELETE recurse -> HTTP {code}: {b[:160]!r}")
    code, b, _, _ = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/a.txt')}")
    if code != 200:
        raise Fail(f"DELETE file -> HTTP {code}: {b[:160]!r}")
    code, b, _, _ = _get(ctx, sid, f"{d}/a.txt", expect=None)
    _refused(code, b, 404, "GET after DELETE")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/list?path={g.q(d + '/x')}")
    _refused(code, b, 404, "list of a deleted dir")


@check("files.deep.native_error_contracts", "files")
def native_error_contracts(ctx):
    """Bad input on every native files op -> 400 with a code; unknown paths -> 404 with a code;
    an unknown sandbox -> 404 sandbox_not_found on every op; nothing is a 500."""
    sid = _box(ctx)
    S = f"/v1/sandboxes/{sid}"
    nul = "/root/a%00b"
    bad = [  # (method, path, body, json, wanted status, what)
        ("GET", f"{S}/files?path=", None, None, 400, "GET empty path"),
        ("PUT", f"{S}/files?path=", b"x", None, 400, "PUT empty path"),
        ("GET", f"{S}/files?path=/root/../etc/passwd", None, None, 400, "GET .."),
        ("PUT", f"{S}/files?path=/root/../x", b"x", None, 400, "PUT .."),
        ("PUT", f"{S}/files/atomic?path=/root/../x", b"x", None, 400, "PUT atomic .."),
        ("GET", f"{S}/files?path={nul}", None, None, 400, "GET NUL"),
        ("GET", f"{S}/files/stat?path=/root/../etc", None, None, 400, "stat .."),
        ("GET", f"{S}/files/stat?path=", None, None, 400, "stat empty path"),
        ("GET", f"{S}/files/list?path=/root/../etc", None, None, 400, "list .."),
        ("DELETE", f"{S}/files?path=/root/../tmp", None, None, 400, "DELETE .."),
        ("GET", f"{S}/files/find?path=/root/../etc&pattern=*", None, None, 400, "find .."),
        ("GET", f"{S}/files/grep?path=/root", None, None, 400, "grep without pattern"),
        ("GET", f"{S}/files/grep?path=/root/../etc&pattern=x", None, None, 400, "grep .."),
        ("POST", f"{S}/files/mkdir?path=", None, None, 400, "mkdir empty path"),
        ("POST", f"{S}/files/mkdir?path=/root/../x", None, None, 400, "mkdir .."),
        ("POST", f"{S}/files/replace", None, {"path": "/root"}, 400, "replace without find/replace"),
        ("POST", f"{S}/files/replace", None, {"path": "/root/../etc", "find": "a", "replace": "b"}, 400, "replace .."),
        ("GET", f"{S}/files?path=/root/nope-{uuid.uuid4().hex[:6]}", None, None, 404, "GET missing"),
        ("GET", f"{S}/files/stat?path=/root/nope", None, None, 404, "stat missing"),
        ("GET", f"{S}/files/list?path=/root/nope", None, None, 404, "list missing"),
        ("DELETE", f"{S}/files?path=/root/nope", None, None, 404, "DELETE missing"),
    ]
    ghost = "/v1/sandboxes/sbx_00000000000000000000000000"
    for p in ("files?path=/root/a", "files/stat?path=/root/a", "files/list?path=/root", "files/find?path=/root",
              "files/grep?path=/root&pattern=a"):
        bad.append(("GET", f"{ghost}/{p}", None, None, 404, f"unknown sandbox GET {p.split('?')[0]}"))
    bad += [("PUT", f"{ghost}/files?path=/root/a", b"x", None, 404, "unknown sandbox PUT"),
            ("PUT", f"{ghost}/files/atomic?path=/root/a", b"x", None, 404, "unknown sandbox PUT atomic"),
            ("DELETE", f"{ghost}/files?path=/root/a", None, None, 404, "unknown sandbox DELETE"),
            ("POST", f"{ghost}/files/mkdir?path=/root/a", None, None, 404, "unknown sandbox mkdir"),
            ("POST", f"{ghost}/files/replace", None, {"path": "/root", "find": "a", "replace": "b"}, 404, "unknown sandbox replace")]
    broken = []
    for method, path, data, js, want, what in bad:
        code, b, _, _ = _http(ctx, method, path, data=data, js=js, headers=OCTET if data is not None else None)
        try:
            _refused(code, b, want, what)
        except Fail as e:
            broken.append(str(e)[:160])
    code, b, _, _ = _http(ctx, "GET", f"{S}/files?path=/root/a", auth=False)
    if code != 401:
        broken.append(f"no auth -> HTTP {code}, wanted 401")
    ctx.metric("cases", len(bad) + 1)
    if broken:
        raise Fail(f"{len(broken)}/{len(bad) + 1} error contracts broken: " + " | ".join(broken[:6]))


@check("files.deep.misuse_is_4xx_not_500", "files")
def wrong_type_paths(ctx):
    """The caller's mistakes are 4xx with a code, never a 500: mkdir or PUT under a regular file,
    GET/PUT a directory, list a file, DELETE / (docs: refused) — and nothing changes."""
    sid = _box(ctx)
    S = f"/v1/sandboxes/{sid}"
    _put(ctx, sid, "/root/wt/file.txt", b"f")
    cases = [
        ("POST", f"{S}/files/mkdir?path=/root/wt/file.txt/sub", None, "mkdir under a regular file"),
        ("GET", f"{S}/files?path=/root/wt", None, "GET a directory"),
        ("PUT", f"{S}/files?path=/root/wt", b"x", "PUT onto a directory"),
        ("PUT", f"{S}/files?path=/root/wt/file.txt/child", b"x", "PUT under a regular file"),
        ("GET", f"{S}/files/list?path=/root/wt/file.txt", None, "list a regular file"),
        ("DELETE", f"{S}/files?path=/&recurse=true", None, "DELETE / recurse"),
    ]
    broken = []
    for method, path, data, what in cases:
        code, b, _, _ = _http(ctx, method, path, data=data, headers=OCTET if data is not None else None)
        if code == 200 and what == "list a regular file":
            continue  # listing a file as a one-entry dir is an acceptable reading
        if not (400 <= code < 500) or not isinstance((_j(b) or {}).get("code"), str):
            broken.append(f"{what} -> HTTP {code} {b[:100]!r}")
    _, b, _, _ = _get(ctx, sid, "/root/wt/file.txt")
    if b != b"f":
        broken.append(f"the file was changed by the refused calls: {b[:40]!r}")
    out, _, _ = ctx.exec(sid, "ls / | wc -l")
    if int(out.strip() or 0) < 5:
        broken.append(f"/ looks emptied after DELETE / ({out.strip()} entries)")
    if broken:
        raise Fail("; ".join(broken))


@check("files.deep.names_symlinks_empty_binary", "files")
def names_symlinks(ctx):
    """Spaces, unicode, a leading dash and shell metacharacters in names survive PUT/GET/stat/list/
    find/grep/DELETE; symlinks read through and delete as links; empty and all-256-byte files round-trip."""
    sid = _box(ctx)
    d = "/root/gn"
    names = ["with space.txt", "ünïcødé-日本語-🚀.txt", "-leading-dash", "quote'\"s.txt", "semi;colon$(echo pwned)`id`.txt",
             "glob*?[x].txt"]
    for n in names:
        _put(ctx, sid, f"{d}/{n}", f"content of {n}\n".encode())
    ents, _ = _list(ctx, sid, d)
    missing = [n for n in names if n not in ents]
    if missing:
        raise Fail(f"list lost names {missing}; got {sorted(ents)}")
    for n in names:
        _, b, _, _ = _get(ctx, sid, f"{d}/{n}")
        if b != f"content of {n}\n".encode():
            raise Fail(f"GET {n!r} -> {b[:60]!r}")
        st, _ = _stat(ctx, sid, f"{d}/{n}")
        if st["size"] != len(f"content of {n}\n".encode()):
            raise Fail(f"stat {n!r} size {st['size']}")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/grep?path={g.q(d)}&pattern={g.q('content of')}")
    lines = (_j(b) or {}).get("lines") or []
    if code != 200 or len(lines) != len(names):
        raise Fail(f"grep over odd names -> HTTP {code}, {len(lines)} lines, wanted {len(names)}: {lines[:3]}")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/find?path={g.q(d)}&pattern={g.q('with space.txt')}")
    if code != 200 or (_j(b) or {}).get("matches") != [f"{d}/with space.txt"]:
        raise Fail(f"find an exact name with a space -> HTTP {code} {b[:160]!r}")
    out, _, _ = ctx.exec(sid, "ls /root /tmp / | grep -c pwned || true", check_rc=False)
    if out.strip() not in ("0", ""):
        raise Fail("a shell metacharacter in a file name was executed somewhere")
    # symlinks: through, dangling, to a directory; deleting the link keeps the target
    _put(ctx, sid, f"{d}/target.txt", b"target-bytes")
    ctx.exec(sid, f"cd {d} && ln -s target.txt link && ln -s /nonexistent-{uuid.uuid4().hex[:4]} dangling && ln -s /etc etclink")
    _, b, _, _ = _get(ctx, sid, f"{d}/link")
    if b != b"target-bytes":
        raise Fail(f"GET through a symlink -> {b[:40]!r}")
    code, b, _, _ = _get(ctx, sid, f"{d}/dangling", expect=None)
    _refused(code, b, 404, "GET a dangling symlink")
    ents, _ = _list(ctx, sid, d)
    if not {"link", "dangling", "etclink"} <= set(ents):
        raise Fail(f"symlinks missing from list: {sorted(ents)}")
    _, b, _, _ = _get(ctx, sid, f"{d}/etclink/hostname", expect=None)
    code, b, _, _ = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/link')}")
    if code != 200:
        raise Fail(f"DELETE a symlink -> HTTP {code}: {b[:160]!r}")
    _, b, _, _ = _get(ctx, sid, f"{d}/target.txt")
    if b != b"target-bytes":
        raise Fail("deleting the symlink removed or changed its target")
    code, b, _, _ = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/etclink')}&recurse=true")
    out, _, _ = ctx.exec(sid, "test -f /etc/passwd && echo kept || echo GONE", check_rc=False)
    if "kept" not in out:
        raise Fail("DELETE recurse on a symlink to /etc followed the link and deleted /etc contents")
    # empty and binary files
    _put(ctx, sid, f"{d}/empty", b"")
    _, b, hd, _ = _get(ctx, sid, f"{d}/empty")
    if b != b"" or hd.get("content-length") != "0":
        raise Fail(f"empty file -> {len(b)} B content-length={hd.get('content-length')}")
    blob = bytes(range(256)) * 4096
    _put(ctx, sid, f"{d}/all-bytes.bin", blob)
    _, b, _, _ = _get(ctx, sid, f"{d}/all-bytes.bin")
    if _sha(b) != _sha(blob) or _guest_sha(ctx, sid, f"{d}/all-bytes.bin") != _sha(blob):
        raise Fail(f"all-256-byte file changed on the way ({len(b)} B back)")
    for n in names:
        code, b, _, _ = _http(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/' + n)}")
        if code != 200:
            raise Fail(f"DELETE {n!r} -> HTTP {code}: {b[:120]!r}")
    ents, _ = _list(ctx, sid, d)
    if set(names) & set(ents):
        raise Fail(f"deleted names still listed: {sorted(set(names) & set(ents))}")


@check("files.deep.stat_empty_file_has_size", "files")
def stat_empty_size(ctx):
    """stat of a 0-byte file reports size 0 (an omitted size reads as undefined/None in SDKs)."""
    sid = _box(ctx)
    _put(ctx, sid, "/root/es/empty", b"")
    code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/stat?path=/root/es/empty")
    if code != 200 or (_j(b) or {}).get("size") != 0:
        raise Fail(f"stat of an empty file has no size 0 (HTTP {code}): {b[:160]!r}")


@check("files.deep.find_grep_replace", "files")
def find_grep_replace(ctx):
    """find (glob, recursive, max), grep (ERE, path:line:content, max, no match), replace (regex with
    a capture group, glob scoping, '/' in the replacement), each timed."""
    sid = _box(ctx)
    S, d = f"/v1/sandboxes/{sid}", "/root/gs"
    files = {"a.py": "x = 1  # TODO a\nver = v12\n", "b.py": "# TODO b\n", "c.txt": "TODO c\n",
             "sub/d.py": "ver = v7\n"}
    for p, body in files.items():
        _put(ctx, sid, f"{d}/{p}", body.encode())
    script = "; ".join(f"echo n > {d}/many/f{i}.log" for i in range(30))
    ctx.exec(sid, f"mkdir -p {d}/many && {script}")
    code, b, _, ms = _http(ctx, "GET", f"{S}/files/find?path={g.q(d)}&pattern={g.q('*.py')}")
    ctx.time("native_find", ms)
    j = _j(b)
    _fields(j, {"ok": bool, "matches": list}, "find")
    if set(j["matches"]) != {f"{d}/a.py", f"{d}/b.py", f"{d}/sub/d.py"}:
        raise Fail(f"find *.py -> {j['matches']}")
    code, b, _, _ = _http(ctx, "GET", f"{S}/files/find?path={g.q(d)}&pattern={g.q('*.log')}&max=5")
    if len((_j(b) or {}).get("matches") or []) != 5:
        raise Fail(f"find max=5 -> {len((_j(b) or {}).get('matches') or [])} matches")
    code, b, _, _ = _http(ctx, "GET", f"{S}/files/find?path={g.q(d)}&pattern=nomatch-xyz")
    if code != 200 or (_j(b) or {}).get("matches") != []:
        raise Fail(f"find with no match -> HTTP {code} {b[:120]!r}")
    code, b, _, ms = _http(ctx, "GET", f"{S}/files/grep?path={g.q(d)}&pattern=TODO")
    ctx.time("native_grep", ms)
    j = _j(b)
    _fields(j, {"ok": bool, "lines": list}, "grep")
    if sorted(j["lines"]) != sorted([f"{d}/a.py:1:x = 1  # TODO a", f"{d}/b.py:1:# TODO b", f"{d}/c.txt:1:TODO c"]):
        raise Fail(f"grep TODO -> {j['lines']}")
    code, b, _, _ = _http(ctx, "GET", f"{S}/files/grep?path={g.q(d)}&pattern={g.q('v[0-9]+$')}")
    if len((_j(b) or {}).get("lines") or []) != 2:
        raise Fail(f"grep ERE v[0-9]+$ -> {b[:200]!r}")
    code, b, _, _ = _http(ctx, "GET", f"{S}/files/grep?path={g.q(d)}&pattern=TODO&max=1")
    if len((_j(b) or {}).get("lines") or []) != 1:
        raise Fail(f"grep max=1 -> {b[:200]!r}")
    code, b, _, _ = _http(ctx, "GET", f"{S}/files/grep?path={g.q(d)}&pattern=nomatch-xyz")
    if code != 200 or (_j(b) or {}).get("lines") != []:
        raise Fail(f"grep with no match -> HTTP {code} {b[:120]!r}")
    code, b, _, ms = _http(ctx, "POST", f"{S}/files/replace", js={"path": d, "find": "TODO", "replace": "DONE", "glob": "*.py"})
    ctx.time("native_replace", ms)
    j = _j(b)
    _fields(j, {"ok": bool}, "replace")
    for p, want in (("a.py", "x = 1  # DONE a\nver = v12\n"), ("b.py", "# DONE b\n"), ("c.txt", "TODO c\n")):
        _, got, _, _ = _get(ctx, sid, f"{d}/{p}")
        if got.decode() != want:
            raise Fail(f"replace TODO->DONE glob *.py: {p} is {got.decode()!r}, wanted {want!r}")
    _http(ctx, "POST", f"{S}/files/replace", js={"path": d, "find": "v([0-9]+)", "replace": "ver-\\1", "glob": "*.py"})
    _, got, _, _ = _get(ctx, sid, f"{d}/sub/d.py")
    if got != b"ver = ver-7\n":
        raise Fail(f"replace with a capture group -> {got!r}")
    _http(ctx, "POST", f"{S}/files/replace", js={"path": f"{d}/b.py", "find": "DONE", "replace": "a/b"})
    _, got, _, _ = _get(ctx, sid, f"{d}/b.py")
    if got != b"# a/b b\n":
        raise Fail(f"replace with '/' in the replacement -> {got!r}")


@check("files.deep.replace_never_silently_noops", "files")
def replace_not_silent(ctx):
    """A replacement text holding every sed delimiter the API picks from (/#|!@%) must either be
    applied or be reported as failed; ok:true with the file untouched is a silent data loss."""
    sid = _box(ctx)
    _put(ctx, sid, "/root/rp/a.txt", b"KEY=old\n")
    code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/files/replace",
                          js={"path": "/root/rp", "find": "old", "replace": "u/r#l|x!y@z%"})
    j = _j(b) or {}
    _, got, _, _ = _get(ctx, sid, "/root/rp/a.txt")
    if got == b"KEY=u/r#l|x!y@z%\n":
        return
    if code == 200 and j.get("ok") is True:
        raise Fail(f"replace reported ok:true but the file is unchanged ({got!r}); sed said {str(j.get('stdout'))[:120]!r}")
    if not (400 <= code < 500 or j.get("ok") is False):
        raise Fail(f"replace with every delimiter -> HTTP {code} {b[:160]!r}")


@check("files.deep.watch_sse", "files")
def watch_sse(ctx):
    """GET /files/watch streams 'ready', then a 'change' event {ts, type, path} for a file written
    after it; the stream ends by itself after max_seconds."""
    sid = _box(ctx)
    d = "/root/gw"
    ctx.exec(sid, f"mkdir -p {d}")
    path = f"/v1/sandboxes/{sid}/files/watch?path={g.q(d)}&interval_ms=500&max_seconds=8"
    events = queue.Queue()

    def reader():
        req = urllib.request.Request(ctx.t.api + path, headers={"Authorization": f"Bearer {ctx.t.key}",
                                                                "User-Agent": "giga-eval/1", "Accept": "text/event-stream"})
        status = 0
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                status = r.status
                ev = None
                for raw_line in r:
                    line = raw_line.decode("utf-8", "replace").rstrip("\n")
                    if line.startswith("event:"):
                        ev = line[6:].strip()
                    elif line.startswith("data:"):
                        events.put((clock(), ev, line[5:].strip()))
        except urllib.error.HTTPError as e:
            status = e.code
        except Exception as e:  # noqa: BLE001
            events.put((clock(), "client-error", str(e)[:160]))
        ctx.calls.append(("GET", path.split("?")[0], status))
        events.put((clock(), "eof", str(status)))

    t0 = clock()
    th = threading.Thread(target=reader, daemon=True)
    th.start()
    seen, ready_at, change = [], None, None
    deadline = time.time() + 25
    while time.time() < deadline:
        try:
            ts, ev, data = events.get(timeout=1)
        except queue.Empty:
            continue
        seen.append(ev)
        if ev == "ready" and ready_at is None:
            ready_at = ts
            ctx.time("watch_ready", (ts - t0) * 1000)
            _put(ctx, sid, f"{d}/new.txt", b"x")
            wrote = clock()
        elif ev == "change":
            j = json.loads(data)
            if j.get("path") == f"{d}/new.txt":
                change = j
                ctx.time("watch_change_latency", (ts - wrote) * 1000)
        elif ev in ("eof", "client-error", "error"):
            break
    th.join(timeout=15)
    if ready_at is None:
        raise Fail(f"watch never sent 'ready'; events {seen[:8]}")
    if not change:
        raise Fail(f"no 'change' event for {d}/new.txt; events {seen[:12]}")
    _fields(change, {"ts": int, "type": str, "path": str}, "watch change event")
    if change["type"] != "file":
        raise Fail(f"change event type {change['type']!r} for a regular file")
    if seen[-1] != "eof" or th.is_alive():
        raise Fail(f"watch with max_seconds=8 did not end by itself (last event {seen[-1]!r})")


# ---------------------------------------------------------------- native: size and speed

def _put_cap(ctx, sid, path):
    """The single-PUT cap this deployment runs with, as the API states it.

    The cap is min(PT_MAX_REQUEST_BODY_BYTES, PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES - 4 KiB),
    so it differs per deployment: 16 MiB - 4 KiB by default, 128 MiB - 4 KiB on prod.
    One PUT of exactly the request-body cap (GET /v1/volumes/limits max_request_body_bytes)
    asks for it: the API refuses it on its Content-Length with 413 payload_too_large and
    max_bytes, before any write. When the write cap reaches the body cap, that PUT is
    written instead and the body cap is the write cap.
    Returns (cap, body_cap, refused)."""
    code, b, _, _ = _http(ctx, "GET", "/v1/volumes/limits")
    body_cap = (_j(b) or {}).get("max_request_body_bytes") if code == 200 else None
    if not isinstance(body_cap, int) or body_cap < UPLOAD_CAP:
        raise Fail(f"GET /v1/volumes/limits -> HTTP {code} without a usable max_request_body_bytes: {b[:200]!r}")
    code, b, _, _ = _http(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(path)}", data=os.urandom(body_cap),
                          headers=OCTET, timeout=300)
    if code == 200:
        return body_cap, body_cap, False
    c = _refused(code, b, 413, f"a PUT of the {body_cap} B request-body cap")
    cap = (_j(b) or {}).get("max_bytes")
    if c != "payload_too_large" or not isinstance(cap, int) or not 0 < cap < body_cap:
        raise Fail(f"a PUT of the {body_cap} B request-body cap -> 413 {c!r} with max_bytes {cap!r}, "
                   f"wanted payload_too_large and 0 < max_bytes < {body_cap}")
    return cap, body_cap, True


@check("files.deep.upload_cap_and_throughput", "files", cost="heavy")
def upload_cap(ctx):
    """The single-PUT cap is read from the API (413 max_bytes), never assumed: it is at least the
    16 MiB - 4 KiB every deployment promises; a just-under-16-MiB random upload round-trips byte-exact
    and is timed in MB/s; a body of exactly the cap is written byte-exact; one byte over the cap is
    refused 413 payload_too_large with that cap as max_bytes, before any write."""
    sid = _box(ctx)
    cap, body_cap, refused = _put_cap(ctx, sid, "/root/up/probe.bin")
    ctx.metric("put_cap_bytes", cap)
    ctx.metric("request_body_cap_bytes", body_cap)
    if refused:
        code, _, _, _ = _get(ctx, sid, "/root/up/probe.bin", expect=None)
        if code == 200:
            raise Fail(f"a {body_cap} B PUT refused 413 still created the file")
    if cap < UPLOAD_CAP - 4096:
        raise Fail(f"the API caps a PUT at {cap} B, under the {UPLOAD_CAP - 4096} B every deployment promises")
    blob = os.urandom(UPLOAD_CAP - 4096)
    _, ms = _put(ctx, sid, "/root/up/big.bin", blob, timeout=300)
    ctx.time("native_upload_16mib", ms)
    ctx.metric("native_upload_mbps", _mbps(len(blob), ms))
    _, b, _, ms = _get(ctx, sid, "/root/up/big.bin", timeout=300)
    ctx.time("native_download_16mib", ms)
    ctx.metric("native_download_16mib_mbps", _mbps(len(b), ms))
    if _sha(b) != _sha(blob) or _guest_sha(ctx, sid, "/root/up/big.bin") != _sha(blob):
        raise Fail(f"16 MiB upload changed on the way ({len(b)} B back)")
    del b
    if cap != len(blob):
        exact = os.urandom(cap)
        code, b, _, ms = _http(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path=/root/up/exact.bin", data=exact,
                               headers=OCTET, timeout=300)
        ctx.metric("exactly_cap_status", code)
        if code != 200:
            raise Fail(f"a PUT of exactly the {cap} B cap -> HTTP {code}: {b[:160]!r}")
        ctx.metric("native_upload_cap_mbps", _mbps(cap, ms))
        if _guest_sha(ctx, sid, "/root/up/exact.bin") != _sha(exact):
            raise Fail(f"a PUT of exactly the {cap} B cap said 200 but the guest file differs")
        del exact
    if cap == body_cap:
        # One byte more is past Bun's maxRequestBodySize and is refused before the route runs:
        # that refusal is not this route's contract.
        ctx.note(f"write cap equals the {body_cap} B request-body cap; cap + 1 is not sent")
        return
    code, b, _, _ = _http(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path=/root/up/over.bin", data=os.urandom(cap + 1),
                          headers=OCTET, timeout=300)
    c = _refused(code, b, 413, f"a {cap + 1} B upload (cap + 1)")
    if c != "payload_too_large" or (_j(b) or {}).get("max_bytes") != cap:
        raise Fail(f"cap + 1 upload -> {c!r} max_bytes {(_j(b) or {}).get('max_bytes')!r}, "
                   f"wanted payload_too_large and {cap}")
    code, _, _, _ = _get(ctx, sid, "/root/up/over.bin", expect=None)
    if code == 200:
        raise Fail("a refused over-cap upload still created the file")


@check("files.deep.download_100mib_and_ranges", "files", cost="heavy")
def big_download(ctx):
    """A 100 MiB random file made in the guest downloads byte-exact (MB/s); range reads return the
    right slice; a range past the 50 MiB range cap and a file past the 256 MiB download cap are
    answered cleanly (4xx or a short 206), never a 500 or a silently truncated 200."""
    sid = _box(ctx)
    n = 100 * MIB
    out, _, _ = ctx.exec(sid, f"mkdir -p /root/dl && head -c {n} /dev/urandom > /root/dl/big.bin && sha256sum /root/dl/big.bin | cut -c1-64",
                         timeout_ms=120000)
    want = out.strip()
    _, b, hd, ms = _get(ctx, sid, "/root/dl/big.bin", timeout=600)
    ctx.time("native_download_100mib", ms)
    ctx.metric("native_download_100mib_mbps", _mbps(len(b), ms))
    if len(b) != n or _sha(b) != want or hd.get("content-length") not in (None, str(n)):
        raise Fail(f"100 MiB download: {len(b)} B, sha match {_sha(b) == want}, content-length {hd.get('content-length')}")
    off = 50 * MIB + 12345
    _, part, hd, ms = _get(ctx, sid, "/root/dl/big.bin", expect=206, extra=f"&offset={off}&limit={MIB}")
    ctx.time("native_range_1mib", ms)
    if part != b[off:off + MIB] or hd.get("x-total-bytes") != str(n):
        raise Fail(f"range {off}+1MiB returned the wrong bytes ({len(part)} B, total={hd.get('x-total-bytes')})")
    code, part, hd, _ = _get(ctx, sid, "/root/dl/big.bin", expect=None, extra=f"&offset=0&limit={60 * MIB}", timeout=300)
    if code == 206:
        if part != b[:len(part)] or (len(part) < 60 * MIB and hd.get("x-pt-eof") != "false"):
            raise Fail(f"a 60 MiB range came back as {len(part)} B, eof={hd.get('x-pt-eof')}")
        ctx.metric("range_60mib_returned", len(part))
    elif not 400 <= code < 500:
        raise Fail(f"a 60 MiB range -> HTTP {code}")
    del b
    ctx.exec(sid, "truncate -s 300M /root/dl/sparse.bin")
    code, body, hd, _ = _get(ctx, sid, "/root/dl/sparse.bin", expect=None, timeout=600)
    ctx.metric("download_300mib_status", code)
    if code == 200 and len(body) != 300 * MIB:
        raise Fail(f"a 300 MiB file came back 200 with {len(body)} B (silently truncated)")
    if code != 200:
        _refused(code, body, range(400, 500), "a 300 MiB download (past the 256 MiB cap)")


@check("files.deep.concurrent_writes_and_reads", "files")
def concurrent_files(ctx):
    """16 parallel writes of distinct files all land; 8 parallel plain writes to one path are all
    accepted (a torn result is recorded); 16 parallel reads of a 1 MiB file are all exact."""
    sid = _box(ctx)
    blobs = [os.urandom(64 * 1024) for _ in range(16)]
    res = g.parallel(16, lambda i: _http(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path=/root/cc/f{i}.bin",
                                         data=blobs[i], headers=OCTET, timeout=120))
    for i, (code, _, _, ms) in enumerate(res):
        ctx.time("native_put_64k_concurrent", ms)
        if code != 200:
            raise Fail(f"parallel PUT f{i} -> HTTP {code}")
    for i in range(16):
        _, b, _, _ = _get(ctx, sid, f"/root/cc/f{i}.bin")
        if b != blobs[i]:
            raise Fail(f"parallel PUT f{i} came back different ({len(b)} B)")
    same = [bytes([65 + i]) * (256 * 1024) for i in range(8)]
    res = g.parallel(8, lambda i: _http(ctx, "PUT", "/v1/sandboxes/{sid}/files?path=/root/cc/same.bin".format(sid=sid),
                                        data=same[i], headers=OCTET, timeout=120))
    if any(c != 200 for c, _, _, _ in res):
        raise Fail(f"parallel same-path PUT codes {[c for c, _, _, _ in res]}")
    _, b, _, _ = _get(ctx, sid, "/root/cc/same.bin")
    ctx.metric("same_path_plain_torn", b not in same)
    if b not in same:
        ctx.note(f"plain PUTs racing on one path left a mix of writers ({len(b)} B) — /files/atomic is the tool for that")
    big = os.urandom(MIB)
    _put(ctx, sid, "/root/cc/read.bin", big)
    res = g.parallel(16, lambda i: _get(ctx, sid, "/root/cc/read.bin", expect=None))
    bad = [i for i, (c, b, _, _) in enumerate(res) if c != 200 or b != big]
    for _, _, _, ms in res:
        ctx.time("native_get_1mib_concurrent", ms)
    if bad:
        raise Fail(f"{len(bad)}/16 parallel reads wrong")


@check("files.deep.atomic_writes", "files")
def atomic_writes(ctx):
    """PUT /files/atomic: {ok,size,mode,atomic:true}; replaces an existing file byte-exact at the
    requested mode; a just-under-cap atomic upload is exact (MB/s); 8 parallel atomic writes to one
    path leave exactly one writer's bytes; bad paths are 400. A guest agent too old for atomic
    answers 409 with a code (meta.atomic_template names a template that has it)."""
    sid, _ = ctx.create(template=ctx.t.meta.get("atomic_template") or ctx.t.meta.get("proc_template") or None)
    ctx.wait_state(sid, {"running"}, timeout=240, step=0.5)
    S = f"/v1/sandboxes/{sid}"
    code, b, _, ms = _http(ctx, "PUT", f"{S}/files/atomic?path=/root/at/a.txt&mode=0600", data=b"v1", headers=OCTET)
    if code == 409:
        _refused(code, b, 409, "atomic write on an old agent")
        raise Skip(f"template's agent predates atomic writes: {(_j(b) or {}).get('code')}")
    j = _j(b)
    if code != 200:
        raise Fail(f"atomic PUT -> HTTP {code}: {b[:160]!r}")
    _fields(j, {"ok": bool, "size": int, "mode": str, "atomic": bool}, "PUT /files/atomic")
    ctx.time("native_atomic_put_small", ms)
    _, ms = _put(ctx, sid, "/root/at/a.txt", b"version-two", mode="0640", atomic=True)
    _, got, hd, _ = _get(ctx, sid, "/root/at/a.txt")
    if got != b"version-two" or hd.get("x-pt-mode") != "640":
        raise Fail(f"atomic replace -> {got!r} mode {hd.get('x-pt-mode')}")
    blob = os.urandom(UPLOAD_CAP - 4096)
    _, ms = _put(ctx, sid, "/root/at/big.bin", blob, atomic=True, timeout=300)
    ctx.time("native_atomic_upload_16mib", ms)
    ctx.metric("native_atomic_upload_mbps", _mbps(len(blob), ms))
    _, got, _, _ = _get(ctx, sid, "/root/at/big.bin", timeout=300)
    if _sha(got) != _sha(blob):
        raise Fail(f"16 MiB atomic upload changed on the way ({len(got)} B)")
    same = [bytes([65 + i]) * (256 * 1024) for i in range(8)]
    res = g.parallel(8, lambda i: _http(ctx, "PUT", f"{S}/files/atomic?path=/root/at/same.bin", data=same[i], headers=OCTET, timeout=120))
    if any(c != 200 for c, _, _, _ in res):
        raise Fail(f"parallel atomic writes codes {[c for c, _, _, _ in res]}")
    _, got, _, _ = _get(ctx, sid, "/root/at/same.bin")
    if got not in same:
        raise Fail(f"8 parallel ATOMIC writes to one path left a mix ({len(got)} B, {len(set(got))} distinct bytes)")
    out, _, _ = ctx.exec(sid, "ls -A /root/at", check_rc=False)
    if set(out.split()) - {"a.txt", "big.bin", "same.bin"}:
        raise Fail(f"atomic writes left temp files behind: {out.split()}")
    for path in ("/root/../x", ""):
        code, b, _, _ = _http(ctx, "PUT", f"{S}/files/atomic?path={path}", data=b"x", headers=OCTET)
        _refused(code, b, 400, f"atomic PUT path={path!r}")


# ---------------------------------------------------------------- persistence

def _seed_tree(ctx, sid, d):
    """Write a tree that exercises every file property; return {path: sha} plus modes and the symlink."""
    files = {f"{d}/text.txt": b"hello\n", f"{d}/.hidden": b"dot", f"{d}/empty": b"",
             f"{d}/ünï 日本.txt": "unicode name\n".encode(), f"{d}/a/b/c/d/e/deep.txt": b"deep",
             f"{d}/bin.bin": os.urandom(MIB)}
    for p, data in files.items():
        _put(ctx, sid, p, data)
    _put(ctx, sid, f"{d}/run.sh", b"#!/bin/sh\necho ran\n", mode="0750")
    files[f"{d}/run.sh"] = b"#!/bin/sh\necho ran\n"
    ctx.exec(sid, f"ln -s text.txt '{d}/link'")
    return {p: _sha(v) for p, v in files.items()}


def _verify_tree(ctx, sid, d, shas, label):
    for p, sha in shas.items():
        code, b, _, _ = _get(ctx, sid, p, expect=None)
        if code != 200 or _sha(b) != sha:
            raise Fail(f"{label}: {p} -> HTTP {code}, {len(b)} B, sha match {_sha(b) == sha}")
    st, _ = _stat(ctx, sid, f"{d}/run.sh")
    if st["mode"] & 0o777 != 0o750:
        raise Fail(f"{label}: run.sh mode {oct(st['mode'] & 0o777)}, wanted 0750")
    out, _, _ = ctx.exec(sid, f"readlink '{d}/link'; '{d}/run.sh'", check_rc=False)
    if out.split() != ["text.txt", "ran"]:
        raise Fail(f"{label}: symlink/executable lost: {out.strip()!r}")


@check("files.deep.persist_stop_start", "files", cost="heavy")
def persist_stop_start(ctx):
    """A tree written through native and compat surfaces (text, 1 MiB binary, empty, hidden, unicode,
    5-deep, 0750 executable, symlink) is byte-identical after stop->start; while stopped, file calls
    answer 409 sandbox_not_running, not a 500."""
    sid = _box(ctx)
    d = "/root/gp"
    shas = _seed_tree(ctx, sid, d)
    body, ct = _multipart([("file", "c.txt", b"via-compat")])
    code, b, _, _ = _http(ctx, "POST", f"/toolbox/{sid}/files/upload?path={g.q(d + '/compat.txt')}", data=body,
                          headers={"Content-Type": ct})
    if code != 200:
        raise Fail(f"toolbox upload -> HTTP {code}: {b[:160]!r}")
    shas[f"{d}/compat.txt"] = _sha(b"via-compat")
    _verify_tree(ctx, sid, d, shas, "before stop")
    t0 = clock()
    g.stop(ctx, sid)
    ctx.time("stop", (clock() - t0) * 1000)
    for method, path in (("GET", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/text.txt')}"),
                         ("GET", f"/v1/sandboxes/{sid}/files/list?path={g.q(d)}"),
                         ("GET", f"/toolbox/{sid}/files/download?path={g.q(d + '/text.txt')}")):
        code, b, _, _ = _http(ctx, method, path)
        if code >= 500 or code < 400:
            raise Fail(f"{method} {path.split('?')[0]} on a stopped sandbox -> HTTP {code}: {b[:160]!r}")
    t0 = clock()
    g.start(ctx, sid)
    ctx.time("start", (clock() - t0) * 1000)
    _verify_tree(ctx, sid, d, shas, "after stop->start")


@check("files.deep.persist_fork", "files", cost="heavy")
def persist_fork(ctx):
    """A fork sees the parent's tree byte-identical (modes, symlink, unicode, empty, deep); writes on
    either side after the fork stay on that side."""
    sid = _box(ctx)
    d = "/root/gf"
    shas = _seed_tree(ctx, sid, d)
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=240)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"fork -> HTTP {code}: {str(b)[:200]}")
    fid = b["id"]
    ctx.sandboxes.append(fid)
    ctx.created += 1
    ctx.time("fork_call", ms)
    ctx.wait_state(fid, {"running"}, timeout=300)
    _verify_tree(ctx, fid, d, shas, "in the fork")
    _put(ctx, fid, f"{d}/text.txt", b"child\n")
    _put(ctx, sid, f"{d}/parent-only.txt", b"p")
    _, b, _, _ = _get(ctx, sid, f"{d}/text.txt")
    if b != b"hello\n":
        raise Fail(f"a write in the fork leaked into the parent: {b!r}")
    code, _, _, _ = _get(ctx, fid, f"{d}/parent-only.txt", expect=None)
    if code != 404:
        raise Fail(f"a parent write after the fork is visible in the fork (HTTP {code})")


# ---------------------------------------------------------------- toolbox + Daytona compat

def _tb_info(ctx, T, path):
    code, b, _, ms = _http(ctx, "GET", f"{T}/files/info?path={g.q(path)}")
    if code != 200:
        raise Fail(f"{T.split('/')[1]} info {path} -> HTTP {code}: {b[:160]!r}")
    j = _j(b)
    _fields(j, {"name": str, "isDir": bool, "size": int, "mode": str, "permissions": str, "modTime": str,
                "owner": str, "group": str}, f"info {path}")
    return j, ms


@check("toolbox.files.crud_contract", "files")
def toolbox_crud(ctx):
    """On /toolbox and /api/daytona/toolbox: folder, upload (multipart), upload-v2 (raw), list
    (FileInfo[]), info, download, permissions, move (rename, into a dir, a whole dir), DELETE
    (non-empty 409, recursive) — same answers on both surfaces."""
    sid = _box(ctx)
    answers = {}
    for name, T in _surfaces(sid):
        d = f"/root/tb-{name}"
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/folder?path={g.q(d + '/sub')}&mode=755")
        ctx.time(f"{name}_folder", ms)
        if code != 200:
            raise Fail(f"{name} folder -> HTTP {code}: {b[:160]!r}")
        body, ct = _multipart([("file", "x.txt", b"alpha beta\nGamma\n")])
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/upload?path={g.q(d + '/x.txt')}", data=body, headers={"Content-Type": ct})
        ctx.time(f"{name}_upload", ms)
        j = _j(b)
        if code != 200 or not isinstance(j, dict) or j.get("path") != f"{d}/x.txt" or j.get("type") != "file":
            raise Fail(f"{name} upload -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/upload-v2?path={g.q(d + '/raw.bin')}", data=b"\x00\x01raw\xff",
                              headers=OCTET)
        if code != 200 or (_j(b) or {}).get("name") != "raw.bin":
            raise Fail(f"{name} upload-v2 -> HTTP {code}: {b[:160]!r}")
        code, b, _, ms = _http(ctx, "GET", f"{T}/files?path={g.q(d)}")
        ctx.time(f"{name}_list", ms)
        lst = _j(b)
        if code != 200 or not isinstance(lst, list):
            raise Fail(f"{name} list -> HTTP {code}: {b[:160]!r}")
        for e in lst:
            _fields(e, {"name": str, "isDir": bool, "size": int, "mode": str}, f"{name} list entry")
        by = {e["name"]: e for e in lst}
        if set(by) != {"sub", "x.txt", "raw.bin"} or not by["sub"]["isDir"] or by["x.txt"]["size"] != 17:
            raise Fail(f"{name} list -> {by}")
        if any(not e.get("modTime") for e in lst):
            ctx.note(f"{name} list leaves modTime empty (info fills it)")
        info, ms = _tb_info(ctx, T, f"{d}/x.txt")
        ctx.time(f"{name}_info", ms)
        if info["size"] != 17 or info["isDir"] or not info["modTime"]:
            raise Fail(f"{name} info -> {info}")
        code, b, hd, ms = _http(ctx, "GET", f"{T}/files/download?path={g.q(d + '/x.txt')}")
        ctx.time(f"{name}_download", ms)
        if code != 200 or b != b"alpha beta\nGamma\n":
            raise Fail(f"{name} download -> HTTP {code}: {b[:80]!r}")
        _, rb, _, _ = _http(ctx, "GET", f"{T}/files/download?path={g.q(d + '/raw.bin')}")
        if rb != b"\x00\x01raw\xff":
            raise Fail(f"{name} upload-v2 bytes came back as {rb!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/permissions?path={g.q(d + '/x.txt')}&mode=640")
        if code != 200 or _tb_info(ctx, T, f"{d}/x.txt")[0]["mode"] != "640":
            raise Fail(f"{name} permissions mode=640 -> HTTP {code}, mode {_tb_info(ctx, T, d + '/x.txt')[0]['mode']}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/permissions?path={g.q(d + '/x.txt')}&owner=root&group=root")
        if code != 200:
            raise Fail(f"{name} permissions owner/group -> HTTP {code}: {b[:160]!r}")
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/move?source={g.q(d + '/x.txt')}&destination={g.q(d + '/renamed.txt')}")
        ctx.time(f"{name}_move", ms)
        if code != 200:
            raise Fail(f"{name} move (rename) -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/move?source={g.q(d + '/renamed.txt')}&destination={g.q(d + '/sub/y.txt')}")
        moved, _ = _tb_info(ctx, T, f"{d}/sub/y.txt")
        if code != 200 or moved["mode"] != "640" or moved["size"] != 17:
            raise Fail(f"{name} move into a dir -> HTTP {code}, {moved}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/files/info?path={g.q(d + '/x.txt')}")
        if code != 404:
            raise Fail(f"{name} source still exists after move (HTTP {code})")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/move?source={g.q(d + '/sub')}&destination={g.q(d + '/sub2')}")
        code2, b2, _, _ = _http(ctx, "GET", f"{T}/files/download?path={g.q(d + '/sub2/y.txt')}")
        if code != 200 or b2 != b"alpha beta\nGamma\n":
            raise Fail(f"{name} move a directory -> HTTP {code}, child -> {code2} {b2[:40]!r}")
        code, b, _, _ = _http(ctx, "DELETE", f"{T}/files?path={g.q(d + '/sub2')}")
        _refused(code, b, 409, f"{name} DELETE non-empty dir without recursive")
        code, b, _, ms = _http(ctx, "DELETE", f"{T}/files?path={g.q(d)}&recursive=true")
        ctx.time(f"{name}_delete", ms)
        if code != 200:
            raise Fail(f"{name} DELETE recursive -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/files/info?path={g.q(d)}")
        _refused(code, b, 404, f"{name} info after delete")
        answers[name] = (sorted(by), info["size"], info["mode"], moved["mode"])
    if answers["toolbox"] != answers["daytona"]:
        raise Fail(f"/toolbox and /api/daytona/toolbox disagree: {answers}")


@check("toolbox.files.find_search_replace", "files")
def toolbox_find_search_replace(ctx):
    """find is a content grep ([{file,line,content}], 400 without a pattern), search a name glob
    ({files}), replace edits listed files and reports a missing one per file — on both surfaces."""
    sid = _box(ctx)
    for name, T in _surfaces(sid):
        d = f"/root/fs-{name}"
        _put(ctx, sid, f"{d}/a.txt", b"alpha beta\nGamma\n")
        _put(ctx, sid, f"{d}/deep/b.md", b"no greek here\nGamma ray\n")
        code, b, _, ms = _http(ctx, "GET", f"{T}/files/find?path={g.q(d)}&pattern=Gam")
        ctx.time(f"{name}_find", ms)
        hits = _j(b)
        if code != 200 or not isinstance(hits, list):
            raise Fail(f"{name} find -> HTTP {code}: {b[:160]!r}")
        for h in hits:
            _fields(h, {"file": str, "line": int, "content": str}, f"{name} find match")
        if sorted((h["file"], h["line"]) for h in hits) != [(f"{d}/a.txt", 2), (f"{d}/deep/b.md", 2)]:
            raise Fail(f"{name} find Gam -> {hits}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/files/find?path={g.q(d)}")
        _refused(code, b, 400, f"{name} find without a pattern")
        code, b, _, ms = _http(ctx, "GET", f"{T}/files/search?path={g.q(d)}&pattern={g.q('*.md')}")
        ctx.time(f"{name}_search", ms)
        if code != 200 or (_j(b) or {}).get("files") != [f"{d}/deep/b.md"]:
            raise Fail(f"{name} search *.md -> HTTP {code}: {b[:160]!r}")
        code, b, _, _ = _http(ctx, "GET", f"{T}/files/search?path={g.q(d)}&pattern=nomatch-xyz")
        if code != 200 or (_j(b) or {}).get("files") != []:
            raise Fail(f"{name} search with no match -> HTTP {code}: {b[:160]!r}")
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/replace",
                               js={"files": [f"{d}/a.txt", f"{d}/deep/b.md", f"{d}/none.txt"], "pattern": "Gamma", "newValue": "Delta"})
        ctx.time(f"{name}_replace", ms)
        res = _j(b)
        if code != 200 or not isinstance(res, list) or len(res) != 3:
            raise Fail(f"{name} replace -> HTTP {code}: {b[:200]!r}")
        by = {r.get("file"): r for r in res}
        if not by[f"{d}/a.txt"].get("success") or by[f"{d}/none.txt"].get("success") is not False \
                or not by[f"{d}/none.txt"].get("error"):
            raise Fail(f"{name} replace per-file results {res}")
        _, got, _, _ = _get(ctx, sid, f"{d}/deep/b.md")
        if got != b"no greek here\nDelta ray\n":
            raise Fail(f"{name} replace left {got!r}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/replace", js={"files": [], "pattern": "x", "newValue": "y"})
        if code >= 500:
            raise Fail(f"{name} replace with no files -> HTTP {code}")


@check("toolbox.files.bulk_transfer", "files")
def toolbox_bulk(ctx):
    """bulk-upload of 20 files (nested, binary, unicode names) and bulk-download of all of them
    (multipart, byte-exact) on both surfaces, timed; >64 paths -> 413; zero files -> 400."""
    sid = _box(ctx)
    for name, T in _surfaces(sid):
        d = f"/root/bulk-{name}"
        files = {f"{d}/n{i}/f{i}.bin": os.urandom(64 * 1024 + i) for i in range(17)}
        files[f"{d}/ünï 日本.txt"] = "unicode\n".encode()
        files[f"{d}/empty"] = b""
        files[f"{d}/big.bin"] = os.urandom(4 * MIB)
        parts = []
        for i, (p, data) in enumerate(files.items()):
            parts += [(f"files[{i}].path", None, p.encode()), (f"files[{i}].file", f"f{i}", data)]
        body, ct = _multipart(parts)
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/bulk-upload", data=body, headers={"Content-Type": ct}, timeout=180)
        ctx.time(f"{name}_bulk_upload_20", ms)
        ctx.metric(f"{name}_bulk_upload_mbps", _mbps(len(body), ms))
        if code != 200:
            raise Fail(f"{name} bulk-upload of 20 -> HTTP {code}: {b[:160]!r}")
        code, b, hd, ms = _http(ctx, "POST", f"{T}/files/bulk-download", js={"paths": list(files)}, timeout=180)
        ctx.time(f"{name}_bulk_download_20", ms)
        ctx.metric(f"{name}_bulk_download_mbps", _mbps(len(b), ms))
        if code != 200:
            raise Fail(f"{name} bulk-download of 20 -> HTTP {code}: {b[:160]!r}")
        got = _parse_multipart(b, hd.get("content-type", ""))
        wrong = [p for p, data in files.items() if got.get(p) != data]
        if wrong:
            raise Fail(f"{name} bulk round trip wrong for {len(wrong)}/20: {wrong[:3]} (got {sorted(got)[:3]})")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/bulk-download", js={"paths": [f"{d}/empty"] * 65})
        c = _refused(code, b, (400, 413), f"{name} bulk-download of 65 paths")
        ctx.metric(f"{name}_bulk_over_code", c)
        body, ct = _multipart([("unrelated", None, b"x")])
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/bulk-upload", data=body, headers={"Content-Type": ct})
        _refused(code, b, 400, f"{name} bulk-upload with zero files")
        body, ct = _multipart([("notfile", None, b"x")])
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/upload?path={g.q(d + '/nofile')}", data=body, headers={"Content-Type": ct})
        _refused(code, b, 400, f"{name} multipart upload without a file field")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/bulk-download", js={"paths": [f"{d}/does-not-exist"]})
        if code >= 500 or code == 200 and b"does-not-exist" not in b:
            raise Fail(f"{name} bulk-download of a missing path -> HTTP {code}: {b[:160]!r}")


@check("toolbox.files.error_contracts", "files")
def toolbox_errors(ctx):
    """Compat refusals carry {statusCode, message, code}: missing path -> 404, '..' -> 400, missing
    query -> 400, unknown sandbox -> 404, no key -> 401, on both surfaces; never a 500."""
    sid = _box(ctx)
    broken, n = [], 0
    for name, T in _surfaces(sid):
        ghost = T.replace(sid, "sbx_00000000000000000000000000")
        cases = [
            ("GET", f"{T}/files/info?path=/root/nope", None, 404),
            ("GET", f"{T}/files/download?path=/root/nope", None, 404),
            ("GET", f"{T}/files?path=/root/nope", None, 404),
            ("DELETE", f"{T}/files?path=/root/nope", None, 404),
            ("POST", f"{T}/files/permissions?path=/root/nope&mode=600", None, (400, 404)),
            ("POST", f"{T}/files/move?source=/root/nope", None, 400),
            ("POST", f"{T}/files/move?source=/root/nope&destination=/root/nope2", None, (400, 404)),
            ("GET", f"{T}/files/download?path=/root/../etc/passwd", None, 400),
            ("GET", f"{T}/files/info?path=/root/../etc", None, 400),
            ("POST", f"{T}/files/folder?path=/root/../x", None, 400),
            ("GET", f"{T}/files/download", None, 400),
            ("GET", f"{T}/files/find?path=/root", None, 400),
            ("POST", f"{T}/files/bulk-download", {"paths": "notalist"}, 400),
            ("GET", f"{ghost}/files?path=/root", None, 404),
            ("GET", f"{ghost}/files/info?path=/root", None, 404),
            ("GET", f"{ghost}/files/download?path=/root/a", None, 404),
            ("POST", f"{ghost}/process/execute", {"command": "true"}, 404),
        ]
        for method, path, js, want in cases:
            n += 1
            code, b, _, _ = _http(ctx, method, path, js=js)
            try:
                _refused(code, b, want, f"{name} {method} {path.split(sid)[-1][:60]}")
            except Fail as e:
                broken.append(str(e)[:150])
        n += 1
        code, b, _, _ = _http(ctx, "GET", f"{T}/files?path=/root", auth=False)
        if code != 401:
            broken.append(f"{name} without a key -> HTTP {code}")
    ctx.metric("cases", n)
    if broken:
        raise Fail(f"{len(broken)}/{n} compat error contracts broken: " + " | ".join(broken[:6]))


@check("toolbox.files.large_transfer", "files", cost="heavy")
def toolbox_large(ctx):
    """Just-under-cap uploads through upload-v2 (raw) and upload (multipart) are byte-exact and timed
    (MB/s); an over-cap upload is a 413, never a 500; a 64 MiB download is byte-exact and timed."""
    sid = _box(ctx)
    for name, T in _surfaces(sid):
        blob = os.urandom(UPLOAD_CAP - 4096)
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/upload-v2?path=/root/lt/{name}-raw.bin", data=blob, headers=OCTET, timeout=300)
        ctx.time(f"{name}_upload_v2_16mib", ms)
        ctx.metric(f"{name}_upload_v2_mbps", _mbps(len(blob), ms))
        if code != 200 or _guest_sha(ctx, sid, f"/root/lt/{name}-raw.bin") != _sha(blob):
            raise Fail(f"{name} upload-v2 of 16 MiB -> HTTP {code}, bytes intact: "
                       f"{code == 200 and _guest_sha(ctx, sid, f'/root/lt/{name}-raw.bin') == _sha(blob)}")
        body, ct = _multipart([("file", "m.bin", blob[: 8 * MIB])])
        code, b, _, ms = _http(ctx, "POST", f"{T}/files/upload?path=/root/lt/{name}-mp.bin", data=body, headers={"Content-Type": ct}, timeout=300)
        ctx.time(f"{name}_upload_multipart_8mib", ms)
        if code != 200 or _guest_sha(ctx, sid, f"/root/lt/{name}-mp.bin") != _sha(blob[: 8 * MIB]):
            raise Fail(f"{name} multipart upload of 8 MiB -> HTTP {code}")
        code, b, _, _ = _http(ctx, "POST", f"{T}/files/upload-v2?path=/root/lt/{name}-over.bin", data=os.urandom(UPLOAD_CAP + 1),
                              headers=OCTET, timeout=300)
        ctx.metric(f"{name}_over_cap_status", code)
        if code == 200:
            if _guest_sha(ctx, sid, f"/root/lt/{name}-over.bin") == "":
                raise Fail(f"{name} over-cap upload said 200 but wrote nothing")
        else:
            _refused(code, b, 413, f"{name} upload-v2 of 16 MiB + 1")
    want = ctx.exec(sid, f"head -c {64 * MIB} /dev/urandom > /root/lt/dl.bin && sha256sum /root/lt/dl.bin | cut -c1-64",
                    timeout_ms=60000)[0].strip()
    for name, T in _surfaces(sid):
        code, b, _, ms = _http(ctx, "GET", f"{T}/files/download?path=/root/lt/dl.bin", timeout=300)
        ctx.time(f"{name}_download_64mib", ms)
        ctx.metric(f"{name}_download_64mib_mbps", _mbps(len(b), ms))
        if code != 200 or _sha(b) != want:
            raise Fail(f"{name} download of 64 MiB -> HTTP {code}, {len(b)} B, sha match {_sha(b) == want}")


@check("parity.files.native_vs_compat", "files")
def parity_native_compat(ctx):
    """The same file seen through native and both compat surfaces: bytes, size, mode, listing,
    name search and content search agree; a write or delete on one side is seen on the others."""
    sid = _box(ctx)
    d = "/root/par"
    blob = os.urandom(300 * 1024)
    _put(ctx, sid, f"{d}/n.bin", blob, mode="0604")
    _put(ctx, sid, f"{d}/t.txt", b"needle one\nhay\nneedle two\n")
    st, _ = _stat(ctx, sid, f"{d}/n.bin")
    nat_list, _ = _list(ctx, sid, d)
    _, ngrep, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/grep?path={g.q(d)}&pattern=needle")
    _, nfind, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/files/find?path={g.q(d)}&pattern={g.q('*.txt')}")
    nat_lines = sorted((_j(ngrep) or {}).get("lines") or [])
    for name, T in _surfaces(sid):
        _, b, _, _ = _http(ctx, "GET", f"{T}/files/download?path={g.q(d + '/n.bin')}")
        if b != blob:
            raise Fail(f"{name} download differs from the native write ({len(b)} B)")
        info, _ = _tb_info(ctx, T, f"{d}/n.bin")
        if info["size"] != st["size"] or int(info["mode"], 8) != st["mode"] & 0o777:
            raise Fail(f"{name} info size/mode {info['size']}/{info['mode']} vs native stat {st['size']}/{oct(st['mode'] & 0o777)}")
        _, b, _, _ = _http(ctx, "GET", f"{T}/files?path={g.q(d)}")
        tl = {e["name"]: e for e in (_j(b) or [])}
        if set(tl) != set(nat_list) or any(tl[k]["size"] != nat_list[k]["size"] or tl[k]["isDir"] != nat_list[k]["is_dir"] for k in tl):
            raise Fail(f"{name} list {sorted(tl)} vs native {sorted(nat_list)}")
        _, b, _, _ = _http(ctx, "GET", f"{T}/files/find?path={g.q(d)}&pattern=needle")
        tlines = sorted(f"{h['file']}:{h['line']}:{h['content']}" for h in (_j(b) or []))
        if tlines != nat_lines:
            raise Fail(f"{name} content find {tlines} vs native grep {nat_lines}")
        _, b, _, _ = _http(ctx, "GET", f"{T}/files/search?path={g.q(d)}&pattern={g.q('*.txt')}")
        if sorted((_j(b) or {}).get("files") or []) != sorted((_j(nfind) or {}).get("matches") or []):
            raise Fail(f"{name} search vs native find disagree: {b[:120]!r} vs {nfind[:120]!r}")
        body, ct = _multipart([("file", "w", f"from {name}".encode())])
        _http(ctx, "POST", f"{T}/files/upload?path={g.q(d + '/' + name + '.txt')}", data=body, headers={"Content-Type": ct})
        _, b, _, _ = _get(ctx, sid, f"{d}/{name}.txt")
        if b != f"from {name}".encode():
            raise Fail(f"a {name} upload reads back natively as {b[:40]!r}")
        _http(ctx, "DELETE", f"{T}/files?path={g.q(d + '/' + name + '.txt')}")
        code, _, _, _ = _get(ctx, sid, f"{d}/{name}.txt", expect=None)
        if code != 404:
            raise Fail(f"a {name} delete is not seen natively (HTTP {code})")
