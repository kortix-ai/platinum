"""A sandbox's first exec, sent as its create's answer arrives, can go out on the connection that carried the create.

The TypeScript SDK in Node.js (packages/sdk-ts/src/transport.ts) sends every call of the process through one
connection pool and waits one event-loop turn before each call, so the connection an answer has just freed serves
the next call. The first exec after a create (held until the sandbox runs, ?wait_for_state=running) then needs no
new connection: no DNS lookup, TCP or TLS, and behind a CDN no cold path to the origin (US-East 2026-12-15, through
https://api.platinum.dev: GET /v1/me took 390-455 ms to its first byte on 4 of 8 new connections, 99-127 ms on a kept
one). That rests on the API keeping an HTTP/1.1 connection open after a held create's answer, and serving the next
call on it at once.

sdk.kept_connection_after_create, raw HTTP on ONE HTTP/1.1 connection to the target's API, as the SDK's pool holds
it: POST /v1/sandboxes?wait_for_state=running, then at once POST /v1/sandboxes/<id>/exec and DELETE
/v1/sandboxes/<id>. Every answer must come on that same connection (the same local address, no reconnect), and none
may say Connection: close. A create refused for capacity (429/503) is sent again on a new connection, at most
CREATE_TRIES times, before the check skips: capacity is not what it tests. A 429 on the exec or the delete is sent
again on the same connection after its Retry-After (the rate limit is not what it tests either). A create whose wait
ran out (202, or wait_timed_out) is polled to running on other connections, then the exec goes on the kept one.

It is raw HTTP, as the other sdk.* checks are (the release gate stages verify/giga, not packages/sdk-ts). Behind a
CDN (cf-ray: Dev and Prod) the kept connection is the client's to the CDN, which is what the SDK's pool holds there;
on the lane it is the API's own.
"""
from __future__ import annotations

import http.client
import json
import ssl
import time
import urllib.parse

from core import Fail, Skip, check, note_born, tag_create

CREATE_TRIES = 3
RATE_LIMIT_TRIES = 3
IDLE_OK_S = 40      # under the API's own Keep-Alive hint (apps/api/src/limits.ts, 50 s): idle longer tests keep-alive
WAIT_MS = 60_000


def _connect(api):
    u = urllib.parse.urlparse(api)
    port = u.port or (443 if u.scheme == "https" else 80)
    if u.scheme == "https":
        return http.client.HTTPSConnection(u.hostname, port, timeout=WAIT_MS / 1000 + 60, context=ssl.create_default_context())
    return http.client.HTTPConnection(u.hostname, port, timeout=WAIT_MS / 1000 + 60)


def _retry_after(h):
    wait = h.get("retry-after", "")
    return min(10.0, float(wait)) if wait.replace(".", "", 1).isdigit() else 2.0


def _call_kept(conn, method, path, key, body=None):
    """_call on the kept connection, sent again on it after a 429's Retry-After (at most RATE_LIMIT_TRIES times)."""
    for attempt in range(RATE_LIMIT_TRIES):
        out = _call(conn, method, path, key, body)
        if out[0] != 429 or attempt == RATE_LIMIT_TRIES - 1:
            return out
        if out[2].get("connection", "").lower() == "close":
            raise Skip(f"{method} {path.split('?')[0]} was rate limited with Connection: close: the rate limit, not "
                       "connection reuse, decided it")
        time.sleep(_retry_after(out[2]))


def _call(conn, method, path, key, body=None):
    """One call on `conn`; (status, parsed body, headers, ms, local address the answer came on)."""
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": f"Bearer {key}", "User-Agent": "giga-eval/1", "Connection": "keep-alive"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    t0 = time.perf_counter()
    conn.request(method, path, body=data, headers=headers)
    r = conn.getresponse()
    raw = r.read()
    ms = round((time.perf_counter() - t0) * 1000, 1)
    try:
        parsed = json.loads(raw or b"null")
    except ValueError:
        parsed = {"raw": raw[:200].decode("utf-8", "replace")}
    local = conn.sock.getsockname() if conn.sock is not None else None
    return r.status, parsed, {k.lower(): v for k, v in r.getheaders()}, ms, local


@check("sdk.kept_connection_after_create", "meta", kind="correctness", cost="light")
def kept_connection_after_create(ctx):
    """A held create's answer leaves its HTTP/1.1 connection open, and the sandbox's first exec and its delete,
    sent at once, are served on it."""
    body = tag_create(ctx.create_body(wait=False), ctx.run_id)
    path = f"/v1/sandboxes?wait_for_state=running&wait_timeout_ms={WAIT_MS}"
    conn = created = None
    for attempt in range(CREATE_TRIES):
        if attempt == 0:
            ctx.reserve()
        conn = _connect(ctx.t.api)
        code, b, h, create_ms, local = _call(conn, "POST", path, ctx.t.key, body)
        if code in (200, 201, 202) and isinstance(b, dict) and b.get("id"):
            created = b
            break
        conn.close()
        if code not in (429, 503):
            raise Fail(f"POST {path} -> HTTP {code}: {str(b)[:200]}")
        time.sleep(_retry_after(h))
    if created is None:
        raise Skip(f"POST /v1/sandboxes refused {CREATE_TRIES} times for capacity (429/503): nothing to exec on")
    sid = created["id"]
    ctx.adopt(sid)
    note_born(ctx, "POST", "/v1/sandboxes", code, created)
    try:
        if code == 202 or created.get("wait_timed_out") or created.get("state") != "running":
            ctx.note(f"create {sid}: HTTP {code} state {created.get('state')!r} (wait ran out); polled to running")
            t0 = time.monotonic()
            ctx.wait_state(sid, {"running"}, timeout=180)
            if time.monotonic() - t0 > IDLE_OK_S:
                raise Skip(f"the create's wait ran out and the box took {time.monotonic() - t0:.0f} s more to run: the "
                           f"kept connection sat idle past {IDLE_OK_S} s, so reuse right after an answer was not exercised")
        if h.get("connection", "").lower() == "close":
            raise Fail(f"the create's answer says Connection: close: the SDK's first exec cannot reuse its connection")
        if "cf-ray" in h:
            ctx.note("behind a CDN: the kept connection is the client's connection to the CDN")
        try:
            code, out, h2, exec_ms, local2 = _call_kept(conn, "POST", f"/v1/sandboxes/{sid}/exec", ctx.t.key,
                                                        {"cmd": ["echo", "ok"], "timeout_ms": 30_000})
        except (http.client.HTTPException, ConnectionError) as e:
            raise Fail(f"the create's connection was closed under the exec sent as the create answered "
                       f"({type(e).__name__}: {e})")
        if local2 != local:
            raise Fail(f"the exec sent as the create answered was not served on the create's connection "
                       f"(local {local} then {local2})")
        res = (out.get("result") or out) if isinstance(out, dict) else {}
        if code != 200 or res.get("exit_code") != 0 or "ok" not in str(res.get("stdout")):
            raise Fail(f"exec on the kept connection -> HTTP {code}: {str(out)[:200]}")
        if h2.get("connection", "").lower() == "close":
            raise Fail("the exec's answer says Connection: close")
        code, _, _, delete_ms, local3 = _call_kept(conn, "DELETE", f"/v1/sandboxes/{sid}", ctx.t.key)
        if local3 != local:
            raise Fail(f"the delete sent after the exec was not served on the same connection (local {local} then {local3})")
        if code == 429:
            ctx.note(f"DELETE /v1/sandboxes/{sid} rate limited {RATE_LIMIT_TRIES} times; the run's cleanup deletes it")
        elif code not in (200, 202, 204, 404):
            raise Fail(f"DELETE /v1/sandboxes/{sid} on the kept connection -> HTTP {code}")
        ctx.metric("create_ms", create_ms)
        ctx.metric("exec_on_kept_connection_ms", exec_ms)
        ctx.metric("delete_on_kept_connection_ms", delete_ms)
        ctx.metric("same_connection", True)
    finally:
        conn.close()
