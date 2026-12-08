"""Account surface, in depth: API keys (scope, expiry, revocation), org/member/invite
routes, secrets (never readable, injected on egress, rotated, unbound), webhooks
(signed, complete, filtered, retried), workers, billing (reads, usage that tracks
what a run consumed, limits round trip, mutations that refuse cleanly), audit, and
the read routes (me, regions, runtimes, capacity, gpu).

Rules every check here keeps:
  - a key, secret, webhook or invite it creates is removed in a finally, and is
    named giga-tmp-* (keys also expire within the hour) so a crashed run's leftovers
    are swept by the next run;
  - no token or secret value is ever printed: Fail messages go through show(), which
    redacts every value the check minted;
  - nothing here mutates account state on prod (mutating() skips), and billing
    mutations are contract-only (bogus ids, invalid bodies): no charge is created.
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import http.server
import json
import os
import secrets as pysecrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import gutil as g
from core import Fail, Skip, check, clock

TMP = "giga-tmp"
SWEEP_AGE_S = 2 * 3600
_HIDE: list = []   # every token / secret value minted in this process: show() redacts them


# ---------------------------------------------------------------- helpers ----

def call(ctx, method, path, body=None, key=None, data=None, headers=None, timeout=60, record=True, retry=True):
    """(status, JSON or None, ms) with any key (key=False: none), recorded for coverage like Ctx.req.
    Retries only what a user's client would: connection errors, 429, 502, 503."""
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if data is None and body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    if key is not False:
        h["Authorization"] = f"Bearer {key or ctx.t.key}"
    code, raw, ms = 0, b"", 0.0
    for attempt in range(4):
        req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
        t0 = clock()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                code, raw = r.status, r.read()
        except urllib.error.HTTPError as e:
            code, raw = e.code, e.read()
        except Exception as e:  # noqa: BLE001
            code, raw = 0, json.dumps({"error": str(e)[:200]}).encode()
        ms = (clock() - t0) * 1000.0
        if retry and code in (0, 429, 502, 503) and attempt < 3:
            time.sleep(1.5 * (attempt + 1))
            continue
        break
    if record:
        ctx.calls.append((method.upper(), path.split("?")[0], code))
    return code, g.jbody(raw), ms


def show(b, n=200):
    s = json.dumps(b, default=str) if not isinstance(b, str) else b
    for v in _HIDE:
        if v:
            s = s.replace(v, "<redacted>")
    return s[:n]


def hide(v):
    if v:
        _HIDE.append(v)
    return v


def expect(code, b, ok, what):
    ok = (ok,) if isinstance(ok, int) else tuple(ok)
    if code not in ok:
        raise Fail(f"{what} -> HTTP {code} (wanted {'|'.join(map(str, ok))}): {show(b)}")
    return b


def has_code(b):
    return isinstance(b, dict) and isinstance(b.get("code"), str) and bool(b["code"])


def refusal(code, b, ok, what, want_code=None):
    """An error response: the status is one of ok, never 5xx; with want_code, that machine code."""
    if code >= 500 or code == 0:
        raise Fail(f"{what} -> HTTP {code} (a server error, wanted {ok}): {show(b)}")
    expect(code, b, ok, what)
    if want_code and (not isinstance(b, dict) or b.get("code") != want_code):
        raise Fail(f"{what} -> {code} code={(b or {}).get('code') if isinstance(b, dict) else None!r}, wanted {want_code!r}")


def mutating(ctx):
    if ctx.t.name == "prod" or ctx.t.api.rstrip("/") in ("https://api.platinum.dev",):
        raise Skip("account-mutating checks never run on prod")


def other_key(ctx):
    k = os.environ.get("GIGA_OTHER_KEY")
    p = ctx.t.meta.get("other_key_file")
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    if not k:
        raise Skip("no second-org key (GIGA_OTHER_KEY or meta.other_key_file)")
    return hide(k)


def iso_in(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + seconds))


def parse_ts(s):
    if not s:
        return None
    from datetime import datetime
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


class Undo:
    """Run every registered cleanup, newest first, whatever happened."""

    def __init__(self, ctx):
        self.ctx, self.fns = ctx, []

    def add(self, what, fn):
        self.fns.append((what, fn))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        for what, fn in reversed(self.fns):
            try:
                fn()
            except Exception as e:  # noqa: BLE001
                self.ctx.note(f"cleanup {what} failed: {type(e).__name__}")
        return False


def whoami(ctx, key=None):
    code, b, _ = call(ctx, "GET", "/v1/me", key=key)
    expect(code, b, 200, "GET /v1/me")
    return b


# ---- keys ----

def sweep_keys(ctx, key=None):
    """Revoke giga-tmp-* keys a crashed run left behind (older than SWEEP_AGE_S)."""
    code, b, _ = call(ctx, "GET", "/v1/auth/api-keys", key=key, record=False)
    if code != 200 or not isinstance(b, list):
        return
    for k in b:
        age = time.time() - (parse_ts(k.get("createdAt")) or time.time())
        if str(k.get("name", "")).startswith(TMP) and not k.get("revokedAt") and age > SWEEP_AGE_S:
            call(ctx, "DELETE", f"/v1/auth/api-keys/{k['id']}", key=key, record=False)
            ctx.note(f"swept stale key {k['id']}")


def mint(ctx, undo, purpose, scopes=("*",), expires_in_s=3600, key=None):
    body = {"name": f"{TMP}-{purpose}-{ctx.run_id}"[:120], "scopes": list(scopes),
            "expires_at": iso_in(expires_in_s) if expires_in_s else None}
    code, b, ms = call(ctx, "POST", "/v1/auth/api-keys", body, key=key)
    if isinstance(b, dict):
        hide(b.get("token"))
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("token") or not b.get("id"):
        raise Fail(f"mint {purpose} key {list(scopes)} -> HTTP {code}: {show(b)}")
    kid = b["id"]
    undo.add(f"revoke {kid}", lambda: call(ctx, "DELETE", f"/v1/auth/api-keys/{kid}", key=key, record=False))
    return kid, b["token"], b, ms


# ---- secrets / webhooks sweeps ----

def sweep_secrets(ctx):
    code, b, _ = call(ctx, "GET", "/v1/secrets?limit=100", record=False)
    for s in (b or {}).get("items", []) if isinstance(b, dict) else []:
        age = time.time() - (parse_ts(s.get("created_at")) or time.time())
        if str(s.get("name", "")).startswith(TMP) and age > SWEEP_AGE_S:
            call(ctx, "DELETE", f"/v1/secrets/{s['id']}", record=False)
            ctx.note(f"swept stale secret {s['id']}")


def sweep_webhooks(ctx):
    code, b, _ = call(ctx, "GET", "/v1/webhooks?limit=200", record=False)
    for w in b if isinstance(b, list) else []:
        age = time.time() - (parse_ts(w.get("createdAt") or w.get("created_at")) or 0)
        if TMP in str(w.get("url", "")) and age > SWEEP_AGE_S:
            call(ctx, "DELETE", f"/v1/webhooks/{w['id']}", record=False)
            ctx.note(f"swept stale webhook {w['id']}")


# The control plane's delivery timings (apps/api/src/webhookEmitter.ts, pinned by test_webhook_ping_wait.py): a
# receiver gets REQUEST_TIMEOUT_MS = 5 s to answer, a failed first attempt is due again BACKOFF_S[0] = 30 s later,
# and the retry loop picks due rows every RETRY_TICK_MS = 30 s.
PING_SUCCESS_WAIT_S = 90   # > 5 + 30 + 30: one retry fits

# GET /v1/webhooks/{id}/deliveries lists newest first, at most 200 rows a page (apps/api/src/api/webhooks.ts).
DELIVERIES_PAGE = 200
# Rows a page shares with the one before it: rows with the same created_at at a page edge can come back in either
# order, so a step of a whole page could skip one.
DELIVERIES_PAGE_OVERLAP = 20
# How deep one read goes for a delivery: ten pages, ~0.5 s on the lane.
DELIVERIES_SCAN_ROWS = 2000


def find_delivery(ctx, wid, dlv, status=None):
    """(row, first page) for delivery `dlv` of hook `wid` (only rows in `status`, when given); row is None when it
    is not in the newest DELIVERIES_SCAN_ROWS, or a string naming a failed read.

    Reads page after page, newest first, because a hook subscribed to sandbox events gets every event of the run's
    org, and the parallel checks all share that org. On 2026-11-16, heavy tier six wide, 41 sandbox lifecycle calls
    in the org landed between the test ping and the first read of its hook's deliveries (12:37:40-12:37:45Z), and ~300
    more over the next 30 s: the ping row read 'success' at once, but below the newest 50 rows, the only page the
    check read, so four PR lane runs failed with 'not reached in 30s'. New rows only arrive above an older one, so
    the ping can move down between two reads but never up past a page already read."""
    first, off = None, 0
    while off < DELIVERIES_SCAN_ROWS:
        q = f"limit={DELIVERIES_PAGE}&offset={off}" + (f"&status={status}" if status else "")
        c, b, _ = call(ctx, "GET", f"/v1/webhooks/{wid}/deliveries?{q}", record=False)
        if c != 200 or not isinstance(b, dict):
            return f"GET deliveries {c}", first
        first = b if first is None else first
        row = next((r for r in b.get("rows", []) if r.get("id") == dlv), None)
        if row is not None or not b.get("has_more"):
            return row, first
        off += DELIVERIES_PAGE - DELIVERIES_PAGE_OVERLAP
    return None, first


def wait_ping_success(ctx, wid, dlv, timeout=PING_SUCCESS_WAIT_S, step=1.0):
    """(ping row, first deliveries page) of hook `wid` once its test ping `dlv` reads 'success'. /test answers
    after the first attempt's outcome is written, so that is normally at once. A first attempt that did not succeed
    (a non-2xx answer, or none within the 5 s timeout) leaves the row 'failed' until the retry loop sends it again,
    35-65 s after the ping. Fails with the ping row as last read (status, attempt, response code, error, or that it
    was not found), so a timeout says which of those it was."""
    last: dict = {}

    def ping_success():
        row, page = find_delivery(ctx, wid, dlv)
        if isinstance(row, str):
            last["row"] = row
            return None
        last["row"] = ({k: row.get(k) for k in ("status", "attempt", "response_code", "error_message")} if row
                       else f"not in the newest {DELIVERIES_SCAN_ROWS} deliveries")
        return (row, page) if row and row.get("status") == "success" else None
    try:
        return g.until(ping_success, timeout, step, "the ping delivery recorded as success")
    except Fail as e:
        raise Fail(f"{e}; the ping row last read {last.get('row')}") from None


# ---- a webhook receiver: on the runner (meta.webhook_receiver) or in a sandbox behind the edge ----

RECEIVER = r"""
import base64, http.server, json, sys, time
LOG = "/tmp/giga-hook.jsonl"
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _h(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else b""
        rec = {"t": time.time(), "m": self.command, "path": self.path,
               "h": {k.lower(): v for k, v in self.headers.items()}, "b64": base64.b64encode(body).decode()}
        with open(LOG, "a") as f:
            f.write(json.dumps(rec) + "\n")
        code = 500 if self.path.startswith("/fail") else 200
        out = b"ok" if code == 200 else b"nope"
        self.send_response(code)
        self.send_header("content-type", "text/plain")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)
    do_GET = do_POST = do_PUT = _h
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), H).serve_forever()
"""

_RUNNER = {"srv": None, "url": None, "log": [], "lock": threading.Lock()}


class _QuietServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass   # a sender resetting its keep-alive connection is not our business


def _runner_receiver(cfg):
    """One request logger per runner process (checks share it and filter by their own path
    tag). cfg: {"url": "http://<public ip>", "ports": [80, 443]}. None if no port binds."""
    with _RUNNER["lock"]:
        if _RUNNER["srv"] is not None:
            return _RUNNER["url"]
        log = _RUNNER["log"]

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _h(self):
                n = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(n) if n else b""
                log.append({"t": time.time(), "m": self.command, "path": self.path,
                            "h": {k.lower(): v for k, v in self.headers.items()}, "raw": body})
                code = 500 if self.path.startswith("/fail") else 200
                out = b"ok" if code == 200 else b"nope"
                self.send_response(code)
                self.send_header("content-type", "text/plain")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            do_GET = do_POST = do_PUT = _h

            def log_message(self, *a):
                pass
        for port in cfg.get("ports", [80]):
            try:
                srv = _QuietServer(("0.0.0.0", int(port)), H)
            except OSError:
                continue
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            _RUNNER["srv"], _RUNNER["url"] = srv, f"{cfg['url'].rstrip('/')}:{port}"
            return _RUNNER["url"]
    return None


class Receiver:
    """Where webhook deliveries land. .url is public; .records() is every request so far,
    each {t, m, path, h (lower-cased), raw (bytes)}."""

    def __init__(self, ctx, port=8766):
        self.ctx, self.sid = ctx, None
        cfg = ctx.t.meta.get("webhook_receiver")
        self.url = _runner_receiver(cfg) if cfg else None
        if self.url:
            return
        sid, _ = ctx.create()
        g.put_file(ctx, sid, "/root/giga_recv.py", RECEIVER.encode())
        out, _, _ = ctx.exec(sid, f"command -v python3 >/dev/null 2>&1 || {{ echo NOPY; exit 0; }}; "
                                  f"setsid python3 /root/giga_recv.py {port} </dev/null >/tmp/giga-recv.out 2>&1 & {g.sh_wait_port(port)}; echo READY",
                             check_rc=False)
        if "NOPY" in out:
            raise Skip(f"template {ctx.t.template} has no python3 for the receiver")
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, "public": True})
        url = (b or {}).get("url") if isinstance(b, dict) else None
        if code not in (200, 201) or not url:
            raise Fail(f"expose receiver -> {code}: {show(b)}")
        if not g.resolvable(url):
            raise Skip(f"preview host of {url[:60]} does not resolve from this runner")
        g.until(lambda: g.raw(ctx, "GET", g.url_with_path(url, "probe"), auth=False, absolute=True, timeout=15)[0] == 200,
                60, 1, "the receiver sandbox answering through the edge")
        self.sid, self.url = sid, url

    def at(self, path):
        return g.url_with_path(self.url, path)

    def records(self):
        if not self.sid:
            return list(_RUNNER["log"])
        code, body = g.get_file(self.ctx, self.sid, "/tmp/giga-hook.jsonl", expect=None)
        out = []
        for line in (body.decode("utf-8", "replace").splitlines() if code == 200 else []):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            r["raw"] = base64.b64decode(r.get("b64") or "")
            out.append(r)
        return out


def sig_ok(rec, secret):
    want = "sha256=" + hmac.new(secret.encode(), rec["raw"], hashlib.sha256).hexdigest()
    return hmac.compare_digest(rec["h"].get("x-pt-signature", ""), want)


def envelope(rec):
    try:
        return json.loads(rec["raw"])
    except ValueError:
        return None


# ===================================================================== auth ==

@check("auth.identity_and_org_reads", "auth", needs=("user_token",))
def identity_reads(ctx):
    """/v1/me, /v1/auth/me, config, scopes, orgs, members, quota and invite lists agree
    with each other and carry their documented fields."""
    me = whoami(ctx)
    for f in ("orgId", "userId"):
        if not me.get(f):
            raise Fail(f"/v1/me lacks {f}: {show(me)}")
    code, am, ms = call(ctx, "GET", "/v1/auth/me")
    expect(code, am, 200, "GET /v1/auth/me")
    ctx.time("auth_me", ms)
    org_of = am.get("orgId") or (am.get("org") or {}).get("id")
    if org_of and org_of != me["orgId"]:
        raise Fail(f"/v1/auth/me org {org_of} != /v1/me org {me['orgId']}")
    if not am.get("apiKeyId"):
        raise Fail("/v1/auth/me with an API key does not name the key (apiKeyId)")
    feats = am.get("features")
    if not isinstance(feats, dict) or not all(isinstance(v, bool) for v in feats.values()):
        raise Fail(f"/v1/auth/me features is not a map of booleans: {show(feats)}")

    code, cfg, _ = call(ctx, "GET", "/v1/auth/config", key=False)
    if code == 401:
        code, cfg, _ = call(ctx, "GET", "/v1/auth/config")
    expect(code, cfg, 200, "GET /v1/auth/config")

    code, sc, _ = call(ctx, "GET", "/v1/auth/scopes")
    expect(code, sc, 200, "GET /v1/auth/scopes")
    res = {r.get("key"): r for r in sc.get("resources", [])}
    for need in ("sandboxes", "templates", "secrets"):
        if need not in res:
            raise Fail(f"/v1/auth/scopes lacks resource {need}: {sorted(res)}")
    presets = {p.get("key"): p for p in sc.get("presets", [])}
    if presets.get("full", {}).get("scopes") != ["*"]:
        raise Fail(f"the 'full' preset is not ['*']: {show(presets.get('full'))}")
    if any(s.startswith("secrets") for s in presets.get("read", {}).get("scopes", [])):
        raise Fail("the read-only preset grants a secrets scope")

    code, orgs, _ = call(ctx, "GET", "/v1/auth/orgs")
    expect(code, orgs, 200, "GET /v1/auth/orgs")
    rows = orgs if isinstance(orgs, list) else orgs.get("orgs", [])
    mine = [o for o in rows if (o.get("id") or o.get("orgId")) == me["orgId"]]
    if not mine:
        raise Fail(f"/v1/auth/orgs does not list the caller's own org {me['orgId']}")

    code, mem, _ = call(ctx, "GET", "/v1/auth/orgs/members")
    expect(code, mem, 200, "GET /v1/auth/orgs/members")
    mrows = mem if isinstance(mem, list) else mem.get("members", [])
    if not any((m.get("userId") or m.get("user_id") or (m.get("user") or {}).get("id")) == me["userId"] for m in mrows):
        raise Fail(f"/v1/auth/orgs/members does not list the caller {me['userId']}")

    code, qt, _ = call(ctx, "GET", "/v1/auth/orgs/quota")
    expect(code, qt, 200, "GET /v1/auth/orgs/quota")
    # sandboxes.cap is derived from the aggregate pool and is null exactly when the
    # pool is unlimited on every dimension (an enterprise org, auth.ts /orgs/quota);
    # inflight and templates always carry an int cap.
    pool = qt.get("pool") or {}
    pool_caps = [(pool.get(d) or {}).get("cap", "absent") for d in ("cpu", "ramMb", "diskGb")]
    for k in ("sandboxes", "inflight", "templates"):
        v = qt.get(k) or {}
        if not isinstance(v.get("used"), int) or v["used"] < 0:
            raise Fail(f"quota.{k}.used is not a non-negative int: {show(v)}")
        cap = v.get("cap")
        if k == "sandboxes" and cap is None:
            if any(c is not None for c in pool_caps):
                raise Fail(f"quota.sandboxes.cap is null (unlimited) but the pool is capped: {show(pool)}")
        elif not isinstance(cap, int):
            raise Fail(f"quota.{k}.cap is not an int: {show(v)}")

    code, inv, _ = call(ctx, "GET", "/v1/auth/orgs/invites")
    expect(code, inv, 200, "GET /v1/auth/orgs/invites")
    code, rec, _ = call(ctx, "GET", "/v1/auth/orgs/invites/received")
    expect(code, rec, 200, "GET /v1/auth/orgs/invites/received")
    code, cnt, _ = call(ctx, "GET", "/v1/auth/orgs/invites/received/count")
    expect(code, cnt, 200, "GET /v1/auth/orgs/invites/received/count")
    n_rec = len(rec if isinstance(rec, list) else rec.get("invites", []))
    if cnt.get("count") != n_rec:
        raise Fail(f"received/count {cnt.get('count')} != len(received) {n_rec}")

    code, body = g.raw(ctx, "GET", "/v1/auth/invite-email-preview?org=giga&daysLeft=3")
    ctx.calls.append(("GET", "/v1/auth/invite-email-preview", code))
    if code == 200 and b"<" not in body[:200]:
        raise Fail("invite-email-preview 200 is not HTML")
    if code not in (200, 404):
        raise Fail(f"invite-email-preview -> {code}")


@check("auth.api_key_scope_and_revocation", "auth")
def key_lifecycle(ctx):
    """Mint a sandboxes:read key: the token is shown once (never in the list), it reads
    sandboxes, it cannot create one, mint a key, or read secrets/webhooks/billing/audit;
    revoking it makes every later request 401 at once (warm caches on every CP node first)."""
    mutating(ctx)
    with Undo(ctx) as undo:
        sweep_keys(ctx)
        kid, tok, b, ms = mint(ctx, undo, "ro", scopes=["sandboxes:read"])
        ctx.time("key_mint", ms)
        if not tok.startswith("pt_live_") or not tok.startswith(b.get("prefix", "\0")) or b.get("scopes") != ["sandboxes:read"]:
            raise Fail(f"mint response: prefix/scopes do not describe the token: {show({k: v for k, v in b.items() if k != 'token'})}")
        code, lst, _ = call(ctx, "GET", "/v1/auth/api-keys")
        expect(code, lst, 200, "GET /v1/auth/api-keys")
        if tok in json.dumps(lst) or tok.split("_")[-1] in json.dumps(lst):
            raise Fail("GET /v1/auth/api-keys returns the token (or its secret half)")
        row = next((k for k in lst if k.get("id") == kid), None)
        if not row or row.get("prefix") != b["prefix"] or row.get("revokedAt") or "token" in row or "hash" in row:
            raise Fail(f"list row for the new key is wrong: {show(row)}")

        code, am, _ = call(ctx, "GET", "/v1/auth/me", key=tok)
        expect(code, am, 200, "the new key on GET /v1/auth/me")
        if am.get("apiKeyId") != kid:
            raise Fail(f"/v1/auth/me with the new key names {am.get('apiKeyId')}, not {kid}")
        code, b2, _ = call(ctx, "GET", "/v1/sandboxes?limit=1", key=tok)
        expect(code, b2, 200, "sandboxes:read key GET /v1/sandboxes")
        denied = [("POST", "/v1/sandboxes", {"template": ctx.t.template}, "sandboxes:write"),
                  ("POST", "/v1/auth/api-keys", {"name": f"{TMP}-escalate", "scopes": ["*"]}, None),
                  ("GET", "/v1/secrets", None, None), ("GET", "/v1/webhooks", None, None),
                  ("GET", "/v1/billing/account", None, None), ("GET", "/v1/audit?limit=1", None, None),
                  ("POST", "/v1/templates", {"name": f"{TMP}-x", "image": "alpine"}, "templates:write")]
        for m, p, body, req in denied:
            code, rb, _ = call(ctx, m, p, body, key=tok)
            if code in (200, 201, 202):
                if m == "POST" and isinstance(rb, dict) and rb.get("id"):
                    rid = rb["id"]
                    cleanup = f"/v1/auth/api-keys/{rid}" if "api-keys" in p else (f"/v1/sandboxes/{rid}" if "sandboxes" in p else f"/v1/templates/{rid}")
                    call(ctx, "DELETE", cleanup, record=False)
                raise Fail(f"a sandboxes:read key was allowed {m} {p} -> {code}")
            refusal(code, rb, 403, f"sandboxes:read key {m} {p}", "insufficient_scope")
            if req and rb.get("required") != req:
                raise Fail(f"{m} {p}: required={rb.get('required')!r}, wanted {req!r}")

        for _ in range(16):   # every CP node answering this host caches the row before the revoke
            call(ctx, "GET", "/v1/auth/me", key=tok, record=False)
        code, rv, ms = call(ctx, "DELETE", f"/v1/auth/api-keys/{kid}")
        expect(code, rv, 200, "DELETE /v1/auth/api-keys/{id}")
        ctx.time("key_revoke", ms)
        t0, served = time.time(), []
        while time.time() - t0 < 8:
            code, _, _ = call(ctx, "GET", "/v1/sandboxes?limit=1", key=tok, record=False, retry=False)
            if code not in (401, 429):
                served.append(code)
        if served:
            raise Fail(f"a revoked key was still served {len(served)} times in the 8 s after DELETE (statuses {sorted(set(served))})")
        code, lst, _ = call(ctx, "GET", "/v1/auth/api-keys")
        row = next((k for k in lst if k.get("id") == kid), None) if isinstance(lst, list) else None
        if row is not None and not row.get("revokedAt"):
            raise Fail("the revoked key's list row has no revokedAt")


@check("auth.api_key_expiry_enforced", "auth")
def key_expiry(ctx):
    """A key minted to expire in 20 s works before and is 401 right after its expiry."""
    mutating(ctx)
    with Undo(ctx) as undo:
        kid, tok, b, _ = mint(ctx, undo, "exp", scopes=["sandboxes:read"], expires_in_s=20)
        exp = parse_ts(b.get("expiresAt"))
        if not exp or abs(exp - (time.time() + 20)) > 15:
            raise Fail(f"expiresAt {b.get('expiresAt')!r} is not ~20 s out")
        code, _, _ = call(ctx, "GET", "/v1/sandboxes?limit=1", key=tok)
        if code != 200:
            raise Fail(f"a key before its expiry -> {code}")
        time.sleep(max(0.0, exp - time.time()) + 2)
        code, rb, _ = call(ctx, "GET", "/v1/sandboxes?limit=1", key=tok)
        if code != 401:
            raise Fail(f"an expired key -> {code}, wanted 401")


@check("auth.api_key_mint_validation", "auth")
def key_validation(ctx):
    """Minting refuses a past expiry, a garbage date, an unknown scope, a privileged
    host scope and an empty/oversized name, each with its machine code; nothing is minted."""
    mutating(ctx)
    cases = [({"name": f"{TMP}-v", "expires_at": "2020-01-01T00:00:00Z"}, 400, "bad_request"),
             ({"name": f"{TMP}-v", "expires_at": "tomorrow"}, 400, "bad_request"),
             ({"name": f"{TMP}-v", "scopes": ["nonsense:fly"]}, 400, "bad_scope"),
             ({"name": f"{TMP}-v", "scopes": ["host:*"]}, 403, "scope_forbidden"),
             ({"name": f"{TMP}-v", "scopes": ["host"]}, 403, "scope_forbidden"),
             ({"name": ""}, 400, "bad_request"),
             ({"name": "x" * 121}, 400, "bad_request")]
    leaked = []
    for body, want, want_code in cases:
        code, b, _ = call(ctx, "POST", "/v1/auth/api-keys", body)
        if isinstance(b, dict) and b.get("token"):
            hide(b["token"])
            leaked.append(b.get("id"))
            call(ctx, "DELETE", f"/v1/auth/api-keys/{b.get('id')}", record=False)
        refusal(code, b, want, f"mint {show(body, 80)}", want_code)
    if leaked:
        raise Fail(f"invalid mint requests minted keys (revoked): {leaked}")


@check("auth.sandbox_scoped_key", "auth")
def sandbox_scoped_key(ctx):
    """A key scoped to sandbox:<id> drives that sandbox and is refused on a sibling."""
    mutating(ctx)
    with Undo(ctx) as undo:
        a, _ = ctx.create()
        b_, _ = ctx.create()
        kid, tok, _, _ = mint(ctx, undo, "sbx", scopes=[f"sandbox:{a}"])
        code, rb, _ = call(ctx, "GET", f"/v1/sandboxes/{a}", key=tok)
        expect(code, rb, 200, "sandbox-scoped key GET its sandbox")
        code, rb, _ = call(ctx, "POST", f"/v1/sandboxes/{a}/exec", {"cmd": "echo scoped"}, key=tok, timeout=90)
        expect(code, rb, 200, "sandbox-scoped key exec in its sandbox")
        for m, p, body in (("GET", f"/v1/sandboxes/{b_}", None), ("POST", f"/v1/sandboxes/{b_}/exec", {"cmd": "echo x"}),
                           ("POST", f"/v1/sandboxes/{b_}/stop", {}), ("DELETE", f"/v1/sandboxes/{b_}", None)):
            code, rb, _ = call(ctx, m, p, body, key=tok)
            refusal(code, rb, (403, 404), f"sandbox:{a[:12]}… key {m} sibling", None)
            if not has_code(rb):
                raise Fail(f"sandbox-scoped refusal of {m} {p} has no machine code: {show(rb)}")
        code, rb, _ = call(ctx, "GET", "/v1/sandboxes?limit=200", key=tok)
        if code == 200:
            ids = {s.get("id") for s in (rb if isinstance(rb, list) else rb.get("sandboxes", rb.get("items", [])))}
            if b_ in ids:
                ctx.note("a sandbox-scoped key's GET /v1/sandboxes lists sibling sandboxes")
        if g.state_of(ctx, b_) != "running":
            raise Fail("the sibling is no longer running after the scoped key's stop/delete")


@check("auth.org_member_invite_guards", "auth", needs=("user_token",))
def org_guards(ctx):
    """Invite lifecycle (create -> list -> PATCH -> preview -> revoke), plus the guards:
    re-inviting a member 409, org cap 409, switch needs a session, unknown invite/member 404,
    bad accept code 4xx. Last-owner guards run in the throwaway org B, never in A."""
    mutating(ctx)
    me = whoami(ctx)
    code, am, _ = call(ctx, "GET", "/v1/auth/me")
    email = (am.get("user") or {}).get("email") or am.get("email")
    with Undo(ctx) as undo:
        if email:
            code, b, _ = call(ctx, "POST", "/v1/auth/orgs/members/invite", {"email": email, "role": "member"})
            refusal(code, b, 409, "invite an existing member", "already_member")
        target = f"giga-invite-{ctx.run_id.lower()}@example.com"
        code, inv, ms = call(ctx, "POST", "/v1/auth/orgs/members/invite", {"email": target, "role": "member"})
        expect(code, inv, (200, 201), "POST /v1/auth/orgs/members/invite")
        iid = inv.get("id")
        undo.add(f"revoke invite {iid}", lambda: call(ctx, "DELETE", f"/v1/auth/orgs/invites/{iid}", record=False))
        if inv.get("email") != target or inv.get("role") != "member" or not iid:
            raise Fail(f"invite response: {show(inv)}")
        code, lst, _ = call(ctx, "GET", "/v1/auth/orgs/invites")
        rows = lst if isinstance(lst, list) else (lst or {}).get("invites", [])
        if not any(r.get("id") == iid for r in rows):
            raise Fail("the new invite is not in GET /v1/auth/orgs/invites")
        code, p, _ = call(ctx, "PATCH", f"/v1/auth/orgs/invites/{iid}", {"role": "admin"})
        expect(code, p, 200, "PATCH invite role")
        code, p, _ = call(ctx, "PATCH", f"/v1/auth/orgs/invites/{iid}", {"expiresAt": "2020-01-01T00:00:00Z"})
        refusal(code, p, 400, "PATCH invite expiry in the past", "invalid_expiry")
        code, p, _ = call(ctx, "PATCH", f"/v1/auth/orgs/invites/{iid}", {})
        refusal(code, p, 400, "PATCH invite with nothing", None)
        code, pv, _ = call(ctx, "GET", f"/v1/auth/orgs/invites/{iid}/preview")
        expect(code, pv, 200, "GET invite preview")
        if pv.get("valid") is not True or pv.get("role") != "admin":
            raise Fail(f"preview after PATCH role=admin: {show(pv)}")
        code, d, _ = call(ctx, "POST", f"/v1/auth/orgs/invites/{iid}/decline", {})
        refusal(code, d, (403, 404, 409), "the inviter declining someone else's invite", None)
        code, d, _ = call(ctx, "DELETE", f"/v1/auth/orgs/invites/{iid}")
        expect(code, d, 200, "DELETE invite")
        code, pv, _ = call(ctx, "GET", f"/v1/auth/orgs/invites/{iid}/preview")
        if code != 200 or pv.get("valid") is not False:
            raise Fail(f"a revoked invite still previews valid: {code} {show(pv)}")
        code, d, _ = call(ctx, "PATCH", f"/v1/auth/orgs/invites/{iid}", {"role": "member"})
        refusal(code, d, 404, "PATCH a revoked invite", None)

    code, b, _ = call(ctx, "POST", "/v1/auth/orgs/invites/accept", {"code": "giga-not-a-code"})
    refusal(code, b, (400, 403, 404, 410), "accept a bogus invite code", None)
    code, b, _ = call(ctx, "POST", "/v1/auth/orgs/switch", {"orgId": me["orgId"]})
    refusal(code, b, 403, "switch org with an API key (session-only)", None)
    code, b, _ = call(ctx, "DELETE", "/v1/auth/orgs/members/user_giga_nonexistent")
    refusal(code, b, 404, "remove a non-member", None)
    code, b, _ = call(ctx, "PATCH", f"/v1/auth/orgs/members/{me['userId']}", {"role": "superuser"})
    refusal(code, b, 400, "re-role to an unknown role", "bad_request")

    code, qb, _ = call(ctx, "GET", "/v1/auth/me")
    lim = (qb or {}).get("orgLimit") or {}
    if lim.get("owned") is not None and lim.get("cap") is not None and lim["owned"] >= lim["cap"] and not lim.get("exempt"):
        code, b, _ = call(ctx, "POST", "/v1/auth/orgs", {"name": f"{TMP}-cap"})
        if code in (200, 201):
            raise Fail(f"POST /v1/auth/orgs past the cap ({lim['owned']}/{lim['cap']}) created an org: {show(b)}")
        refusal(code, b, 409, "create an org past the cap", "org_limit_reached")

    try:
        kb = other_key(ctx)
    except Skip:
        return
    mb = whoami(ctx, key=kb)
    code, b, _ = call(ctx, "POST", "/v1/auth/orgs/leave", {}, key=kb)
    refusal(code, b, 409, "the last owner leaving org B", None)
    code, b, _ = call(ctx, "PATCH", f"/v1/auth/orgs/members/{mb['userId']}", {"role": "member"}, key=kb)
    refusal(code, b, 409, "demoting org B's last owner", None)


@check("auth.profile_avatar_roundtrip", "auth", needs=("user_token",))
def profile_avatar(ctx):
    """PATCH /v1/auth/profile sets an avatar that GET .../avatar serves byte-exact with an
    ETag (If-None-Match -> 304); null clears it. Runs only when the user has no avatar,
    so the user's own picture is never touched."""
    mutating(ctx)
    me = whoami(ctx)
    path = f"/v1/auth/users/{me['userId']}/avatar"
    code, _ = g.raw(ctx, "GET", path)
    ctx.calls.append(("GET", path, code))
    if code == 200:
        raise Skip("the user already has an avatar; this check does not overwrite it")
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
    try:
        code, b, _ = call(ctx, "PATCH", "/v1/auth/profile", {"image": "data:image/png;base64," + base64.b64encode(png).decode()})
        expect(code, b, 200, "PATCH /v1/auth/profile image")
        code, body = g.raw(ctx, "GET", path)
        if code != 200 or body != png:
            raise Fail(f"avatar GET -> {code}, {len(body)} bytes (wanted the {len(png)} uploaded)")
        req = urllib.request.Request(ctx.t.api + path, headers={"Authorization": f"Bearer {ctx.t.key}", "User-Agent": "giga-eval/1"})
        with urllib.request.urlopen(req, timeout=20) as r:
            etag = r.headers.get("etag")
        if etag:
            code, _ = g.raw(ctx, "GET", path, headers={"If-None-Match": etag})
            if code != 304:
                raise Fail(f"If-None-Match with the current ETag -> {code}, wanted 304")
        code, b, _ = call(ctx, "PATCH", "/v1/auth/profile", {"image": "data:text/html;base64,PGI+"})
        refusal(code, b, 400, "PATCH profile with a non-image data URL", None)
    finally:
        call(ctx, "PATCH", "/v1/auth/profile", {"image": None})
    code, _ = g.raw(ctx, "GET", path)
    if code != 404:
        raise Fail(f"avatar after clearing -> {code}, wanted 404")


# ================================================================== secrets ==

def new_secret(ctx, undo, purpose, allow, headers=("x-giga-token",), key=None):
    value = hide("giga" + pysecrets.token_urlsafe(30).replace("-", "a").replace("_", "b"))
    body = {"name": f"{TMP}-{purpose}-{ctx.run_id}".lower()[:60], "value": value, "allow": list(allow),
            "headers": list(headers), "description": "giga eval"}
    code, b, ms = call(ctx, "POST", "/v1/secrets", body, key=key)
    if code == 503 and has_code(b) and b["code"] == "secrets_unavailable":
        raise Skip("secrets are not configured on this deployment (secrets_unavailable)")
    expect(code, b, 201, f"POST /v1/secrets ({purpose})")
    sid = b["id"]
    undo.add(f"delete secret {sid}", lambda: call(ctx, "DELETE", f"/v1/secrets/{sid}", key=key, record=False))
    return sid, value, b, ms


@check("secrets.lifecycle_never_reveals_value", "secrets", needs=("user_token",))
def secrets_lifecycle(ctx):
    """Create, list, get, patch, rotate and delete a secret: no response ever carries
    the value; rotation bumps current_gen; a deleted secret is 404 and unlisted;
    a duplicate name 409; invalid input refused with its machine code."""
    mutating(ctx)
    with Undo(ctx) as undo:
        sweep_secrets(ctx)
        sid, value, b, ms = new_secret(ctx, undo, "life", ["api.example.com"])
        ctx.time("secret_create", ms)
        if value in json.dumps(b) or b.get("current_gen") != 1 or b.get("allow") != ["api.example.com"]:
            raise Fail(f"create response: {show(b)}")
        code, lst, _ = call(ctx, "GET", "/v1/secrets?limit=100")
        expect(code, lst, 200, "GET /v1/secrets")
        if value in json.dumps(lst):
            raise Fail("GET /v1/secrets returns a secret value")
        if not any(s.get("id") == sid for s in lst.get("items", [])):
            raise Fail("the new secret is not listed")
        code, one, _ = call(ctx, "GET", f"/v1/secrets/{sid}")
        expect(code, one, 200, "GET /v1/secrets/{id}")
        if value in json.dumps(one) or one.get("name") != b.get("name"):
            raise Fail(f"GET one: {show(one)}")
        code, one, _ = call(ctx, "GET", f"/v1/secrets/{b['name']}")
        if code == 200 and value in json.dumps(one):
            raise Fail("GET /v1/secrets/{name} returns the value")

        code, p, _ = call(ctx, "PATCH", f"/v1/secrets/{sid}", {"description": "giga eval, patched"})
        expect(code, p, 200, "PATCH description")
        if p.get("description") != "giga eval, patched" or value in json.dumps(p):
            raise Fail(f"PATCH description: {show(p)}")
        code, p, _ = call(ctx, "PATCH", f"/v1/secrets/{sid}", {"allow": ["api.example.com", "api2.example.com"]})
        expect(code, p, 200, "PATCH allow")
        if sorted(p.get("allow", [])) != ["api.example.com", "api2.example.com"]:
            raise Fail(f"PATCH allow not applied: {show(p)}")
        gen = p.get("current_gen", 1)
        new_value = hide("giga" + pysecrets.token_hex(24))
        code, r, ms = call(ctx, "POST", f"/v1/secrets/{sid}/versions", {"value": new_value})
        expect(code, r, (200, 201), "POST /v1/secrets/{id}/versions")
        ctx.time("secret_rotate", ms)
        if r.get("current_gen") != gen + 1 or new_value in json.dumps(r) or value in json.dumps(r):
            raise Fail(f"rotation: current_gen {r.get('current_gen')} (wanted {gen + 1}) or a value in the body")

        code, d, _ = call(ctx, "POST", "/v1/secrets", {"name": b["name"], "value": "x" * 20, "allow": ["a.example.com"], "headers": ["x-a"]})
        if code == 201:
            call(ctx, "DELETE", f"/v1/secrets/{d.get('id')}", record=False)
        refusal(code, d, 409, "a duplicate secret name", "name_conflict")
        bad = [({"allow": ["*.example.com"]}, "wildcard_allow_forbidden"), ({"headers": ["host"]}, "forbidden_header"),
               ({"value": ""}, None), ({"value": "café ☃"}, None), ({"allow": []}, None), ({"headers": []}, None)]
        for over, want_code in bad:
            body = {"name": f"{TMP}-bad-{ctx.run_id}".lower()[:60], "value": "giga-valid-value-123", "allow": ["a.example.com"],
                    "headers": ["x-a"], **over}
            code, d, _ = call(ctx, "POST", "/v1/secrets", body)
            if code == 201:
                call(ctx, "DELETE", f"/v1/secrets/{d.get('id')}", record=False)
            refusal(code, d, 400, f"create secret with {show(over, 60)}", want_code)
            if not has_code(d):
                raise Fail(f"secret refusal {show(over, 60)} has no machine code: {show(d)}")

        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/{sid}")
        expect(code, d, (200, 204), "DELETE /v1/secrets/{id}")
        code, d, _ = call(ctx, "GET", f"/v1/secrets/{sid}")
        refusal(code, d, 404, "GET a deleted secret", "not_found")
        code, d, _ = call(ctx, "POST", f"/v1/secrets/{sid}/versions", {"value": "giga-after-delete-1"})
        refusal(code, d, 404, "rotate a deleted secret", "not_found")
        code, lst, _ = call(ctx, "GET", "/v1/secrets?limit=100")
        if any(s.get("id") == sid for s in (lst or {}).get("items", [])):
            raise Fail("a deleted secret is still listed")
        code, d, _ = call(ctx, "GET", "/v1/secrets/sec_01GIGAGIGAGIGAGIGAGIGAGIGA")
        refusal(code, d, 404, "GET an unknown secret", "not_found")


@check("secrets.binding_contract", "secrets")
def secrets_binding_contract(ctx):
    """The binding API, independent of guest egress: bind -> the sandbox's secrets view lists
    it (alias, no value, no placeholder) and arms; a duplicate alias or a second binding of
    one header on one host 409; bind by name works; unbind -> gone;
    unbind twice 404; unknown sandbox / unknown secret 404."""
    mutating(ctx)
    with Undo(ctx) as undo:
        cid, _ = ctx.create()
        sec, value, sb, _ = new_secret(ctx, undo, "bc", ["api.example.com"])
        code, bnd, ms = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret_id": sec, "alias": "GIGA_TOKEN"})
        expect(code, bnd, 201, "POST /v1/secrets/bindings")
        ctx.time("bind", ms)
        bid = bnd["id"]
        undo.add(f"unbind {bid}", lambda: call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}", record=False))
        if value in json.dumps(bnd) or "placeholder" in bnd or bnd.get("alias") != bnd.get("env_name"):
            raise Fail(f"binding response: {show(bnd)}")
        code, d, _ = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret": sb["name"], "alias": "GIGA_TOKEN_2"})
        refusal(code, d, 409, "the same secret (same header, same host) under a second alias", "header_already_bound")
        sec2, _, sb2, _ = new_secret(ctx, undo, "bc2", ["api.example.com"], headers=("x-giga-token-2",))
        code, b2, _ = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret": sb2["name"], "alias": "GIGA_TOKEN_2"})
        expect(code, b2, 201, "bind a second secret by name")
        bid2 = b2["id"]
        undo.add(f"unbind {bid2}", lambda: call(ctx, "DELETE", f"/v1/secrets/bindings/{bid2}", record=False))
        code, dup, _ = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret_id": sec, "alias": "GIGA_TOKEN"})
        refusal(code, dup, 409, "a duplicate alias", "env_name_conflict")
        t0 = clock()
        view = g.until(lambda: (lambda r: r[1] if r[0] == 200 and r[1].get("state") == "armed" else None)(
            call(ctx, "GET", f"/v1/sandboxes/{cid}/secrets", record=False)[:2]), 60, 0.5, "the sandbox's secrets armed")
        ctx.time("arm", (clock() - t0) * 1000)
        aliases = sorted(x.get("alias") for x in view.get("secrets", []))
        if aliases != ["GIGA_TOKEN", "GIGA_TOKEN_2"] or value in json.dumps(view):
            raise Fail(f"the sandbox's secrets view: aliases {aliases} (value {'present' if value in json.dumps(view) else 'absent'})")
        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}")
        expect(code, d, (200, 204), "DELETE /v1/secrets/bindings/{id}")
        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}")
        refusal(code, d, (404, 409), "unbind twice", None)
        code, view, _ = call(ctx, "GET", f"/v1/sandboxes/{cid}/secrets")
        if [x.get("alias") for x in (view or {}).get("secrets", [])] != ["GIGA_TOKEN_2"]:
            raise Fail(f"after unbinding GIGA_TOKEN the view shows {[x.get('alias') for x in (view or {}).get('secrets', [])]}")
        for body, what in (({"sandbox_id": "sbx_01GIGAGIGAGIGAGIGAGIGAGIGA", "secret_id": sec, "alias": "X"}, "unknown sandbox"),
                           ({"sandbox_id": cid, "secret_id": "sec_01GIGAGIGAGIGAGIGAGIGAGIGA", "alias": "X"}, "unknown secret"),
                           ({"sandbox_id": cid, "secret_id": sec, "alias": "not a valid alias!"}, "bad alias")):
            code, d, _ = call(ctx, "POST", "/v1/secrets/bindings", body)
            refusal(code, d, (400, 404), f"bind with {what}", None)
            if not has_code(d):
                raise Fail(f"bind with {what} -> {code} without a machine code")
        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/{sec2}")
        expect(code, d, (200, 204), "delete a bound secret")
        code, view, _ = call(ctx, "GET", f"/v1/sandboxes/{cid}/secrets")
        live = [x for x in (view or {}).get("secrets", []) if x.get("alias") == "GIGA_TOKEN_2" and not x.get("revoked_at")]
        if live and str(live[0].get("state") or live[0].get("verdict") or "") == "armed":
            raise Fail(f"deleting a bound secret left its binding live and armed: {show(live[0], 160)}")
        ctx.metric("binding_after_secret_delete", show(live[0], 120) if live else "gone")


ECHO_HOSTS = ("httpbin.org", "postman-echo.com")
ECHO_PY = r"""
import json, sys, urllib.error, urllib.request
try:
    r = urllib.request.urlopen(urllib.request.Request(sys.argv[1], headers={"User-Agent": "giga-eval"}), timeout=20)
    print("STATUS", r.status); print(r.read().decode("utf-8", "replace")[:6000])
except urllib.error.HTTPError as e:
    print("STATUS", e.code); print(e.read().decode("utf-8", "replace")[:2000])
except Exception as e:
    print("ERR", type(e).__name__, str(e)[:300])
"""


def echo(ctx, sid, host):
    """(raw guest output, status, request headers the echo service saw, lower-cased)."""
    out, _, _ = ctx.exec(sid, f"python3 /root/giga_echo.py https://{host}/headers", check_rc=False, timeout_ms=60000)
    first, _, rest = out.partition("\n")
    status = int(first.split()[1]) if first.startswith("STATUS ") else None
    try:
        hdrs = {k.lower(): v for k, v in (json.loads(rest).get("headers") or {}).items()}
    except (ValueError, AttributeError):
        hdrs = {}
    return out, status, hdrs


@check("secrets.binding_injects_on_egress", "secrets", cost="heavy")
def secrets_binding(ctx):
    """Bind a secret to a sandbox and call a public header-echo service from the guest:
    the proxy sets x-giga-token on the allowlisted host (the echo shows the header), the
    guest never sees the value (block mode refuses the echo; redact mode scrubs it; not in
    env or on disk); rotation and stop->start keep it injected; unbinding removes it."""
    mutating(ctx)
    with Undo(ctx) as undo:
        cid, _ = ctx.create()
        g.put_file(ctx, cid, "/root/giga_echo.py", ECHO_PY.encode())
        host, ctl = None, ""
        for h in ECHO_HOSTS:
            ctl, st, hd = echo(ctx, cid, h)
            if st == 200 and hd:
                host = h
                break
        if not host:
            raise Skip(f"guest egress to an echo service failed before any binding: {ctl.strip()[:160]}")
        if "x-giga-token" in hd:
            raise Fail("the echo service saw x-giga-token before any binding")
        sec, value, _, _ = new_secret(ctx, undo, "bind", [host])
        code, bnd, ms = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret_id": sec, "alias": "GIGA_TOKEN"})
        if code == 403 and has_code(bnd) and bnd["code"] == "insufficient_scope":
            raise Skip("this key may not bind secrets (secrets:use / manager)")
        expect(code, bnd, 201, "POST /v1/secrets/bindings")
        ctx.time("bind", ms)
        bid = bnd.get("id")
        undo.add(f"unbind {bid}", lambda: call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}", record=False))
        if value in json.dumps(bnd) or bnd.get("sandbox_id") != cid or bnd.get("alias") != "GIGA_TOKEN":
            raise Fail(f"binding response: {show(bnd)}")
        code, dup, _ = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": cid, "secret_id": sec, "alias": "GIGA_TOKEN"})
        refusal(code, dup, 409, "a second binding under the same alias", "env_name_conflict")

        def armed():
            c, b, _ = call(ctx, "GET", f"/v1/sandboxes/{cid}/secrets", record=False)
            return c == 200 and isinstance(b, dict) and b.get("state") == "armed" and b.get("leased_epoch") == b.get("epoch")
        t0 = clock()
        g.until(armed, 60, 0.5, "the sandbox's secrets armed")
        ctx.time("arm", (clock() - t0) * 1000)

        out, st, hd = echo(ctx, cid, host)
        ctx.metric("block_mode_status", st)
        if value in out:
            raise Fail(f"on_echo=block: the guest read the secret value back from {host} (status {st})")
        if st == 200 and "x-giga-token" in hd:
            raise Fail(f"on_echo=block: {host} echoed x-giga-token and the guest got the response (status 200)")

        code, p, _ = call(ctx, "PATCH", f"/v1/secrets/{sec}", {"on_echo": "redact"})
        expect(code, p, 200, "PATCH on_echo=redact")
        g.until(armed, 60, 0.5, "re-armed after the routing change")

        def injected(want=True):
            o, st_, hd_ = echo(ctx, cid, host)
            for v in _HIDE:
                if v and v in o:
                    raise Fail(f"on_echo=redact: a secret value reached the guest in {host}'s echo")
            return ("x-giga-token" in hd_) == want and st_ == 200
        g.until(injected, 45, 2, f"x-giga-token injected on requests to {host} (redacted in the echo)")
        env, _, _ = ctx.exec(cid, "env; cat /proc/1/environ 2>/dev/null | tr '\\0' '\\n'; grep -rIl --exclude-dir=proc --exclude-dir=sys "
                                  f"-e '{value[:24]}' /etc /root /tmp /run /var 2>/dev/null | head -3", check_rc=False)
        if value[:24] in env:
            raise Fail("the secret value is visible inside the guest (env or a file)")

        new_value = hide("giga" + pysecrets.token_hex(24))
        code, r, _ = call(ctx, "POST", f"/v1/secrets/{sec}/versions", {"value": new_value})
        expect(code, r, (200, 201), "rotate a bound secret")
        g.until(armed, 60, 0.5, "re-armed after rotation")
        g.until(injected, 45, 2, "injection after rotation")

        g.stop(ctx, cid)
        g.start(ctx, cid)
        g.until(armed, 90, 1, "armed after stop->start")
        g.until(injected, 60, 2, "injection after stop->start")

        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}")
        expect(code, d, (200, 204), "DELETE /v1/secrets/bindings/{id}")
        code, d, _ = call(ctx, "DELETE", f"/v1/secrets/bindings/{bid}")
        refusal(code, d, (404, 409), "unbind twice", None)
        t0 = clock()
        g.until(lambda: injected(want=False), 60, 2, "no x-giga-token after unbind")
        ctx.time("unbind_propagation", (clock() - t0) * 1000)
        code, d, _ = call(ctx, "POST", "/v1/secrets/bindings", {"sandbox_id": "sbx_01GIGAGIGAGIGAGIGAGIGAGIGA", "secret_id": sec, "alias": "X"})
        refusal(code, d, 404, "bind to an unknown sandbox", None)


# ================================================================= webhooks ==

def new_webhook(ctx, undo, url, events, secret=None, key=None):
    body = {"url": url, "events": list(events)}
    if secret:
        body["secret"] = secret
    code, b, ms = call(ctx, "POST", "/v1/webhooks", body, key=key)
    expect(code, b, 201, f"POST /v1/webhooks {events}")
    hide(b.get("secret_returned_once"))
    wid = b["id"]
    undo.add(f"delete webhook {wid}", lambda: call(ctx, "DELETE", f"/v1/webhooks/{wid}", key=key, record=False))
    return wid, b, ms


@check("webhooks.signed_complete_and_filtered", "webhooks", cost="heavy")
def webhooks_e2e(ctx):
    """A receiver (on the runner, or in a sandbox behind the edge) gets the ping and sandbox.created / state_updated(stopped) /
    deleted for a sandbox, each signed (HMAC over the raw body), in the documented
    envelope; the secret is shown once; a second hook PATCHed to ['sandbox.deleted'] gets
    only that event; deliveries record success; a deleted hook is 404 everywhere."""
    mutating(ctx)
    with Undo(ctx) as undo:
        sweep_webhooks(ctx)
        me = whoami(ctx)
        rcv = Receiver(ctx)
        secret = hide("giga-" + pysecrets.token_hex(16))
        tag = f"{TMP}-{ctx.run_id}"
        w1, b, ms = new_webhook(ctx, undo, rcv.at(f"hook1/{tag}"),
                                ["sandbox.created", "sandbox.state_updated", "sandbox.deleted"], secret)
        ctx.time("webhook_create", ms)
        if b.get("secret_returned_once") != secret:
            raise Fail("secret_returned_once is not the secret we sent")
        w2, b2, _ = new_webhook(ctx, undo, rcv.at(f"hook2/{tag}"), ["template.state_updated"])
        secret2 = b2.get("secret_returned_once") or ""
        if len(secret2) < 16:
            raise Fail("a webhook created without a secret did not get a generated one (>=16 chars)")
        code, p, _ = call(ctx, "PATCH", f"/v1/webhooks/{w2}", {"events": ["sandbox.deleted"]})
        expect(code, p, 200, "PATCH webhook events")
        if p.get("events") != ["sandbox.deleted"]:
            raise Fail(f"PATCH events not applied: {show(p)}")

        code, lst, _ = call(ctx, "GET", "/v1/webhooks")
        expect(code, lst, 200, "GET /v1/webhooks")
        if secret in json.dumps(lst) or secret2 in json.dumps(lst):
            raise Fail("GET /v1/webhooks returns a signing secret")
        if not {w1, w2} <= {w.get("id") for w in lst}:
            raise Fail("the new webhooks are not listed")
        code, pg, _ = call(ctx, "GET", "/v1/webhooks?paginated=true&limit=1")
        expect(code, pg, 200, "GET /v1/webhooks?paginated=true")
        if not isinstance(pg.get("rows"), list) or len(pg["rows"]) != 1 or pg.get("total", 0) < 2 or pg.get("has_more") is not True:
            raise Fail(f"paginated list: {show(pg)}")

        t0 = time.time()
        code, t, _ = call(ctx, "POST", f"/v1/webhooks/{w1}/test", {})
        expect(code, t, 202, "POST /v1/webhooks/{id}/test")
        dlv = t.get("delivery_id")
        ping = g.until(lambda: [r for r in rcv.records() if r["path"].startswith(f"/hook1/{tag}") and r["h"].get("x-pt-event") == "ping"],
                       30, 1, "the ping at the receiver")[0]
        ctx.time("ping_delivery", (ping["t"] - t0) * 1000)

        t_created = time.time()
        sid, _ = ctx.create()

        def ev(path, event, pred=lambda d: True):
            return [r for r in rcv.records() if r["path"].startswith(f"{path}/{tag}") and r["h"].get("x-pt-event") == event
                    and (envelope(r) or {}).get("data", {}).get("sandbox_id") == sid and pred((envelope(r) or {}).get("data", {}))]
        created = g.until(lambda: ev("/hook1", "sandbox.created"), 60, 1, "sandbox.created at the receiver")
        ctx.time("created_event_lag", (created[0]["t"] - t_created) * 1000)   # from the create call, not its return
        t_stop = time.time()
        g.stop(ctx, sid)
        stopped = g.until(lambda: ev("/hook1", "sandbox.state_updated", lambda d: d.get("state") == "stopped"), 90, 1,
                          "sandbox.state_updated state=stopped")
        ctx.time("stopped_event_lag", (stopped[0]["t"] - t_stop) * 1000)
        t_del = time.time()
        ctx.delete(sid)
        ctx.sandboxes.remove(sid)
        deleted = g.until(lambda: ev("/hook1", "sandbox.deleted"), 60, 1, "sandbox.deleted at the receiver")
        ctx.time("deleted_event_lag", (deleted[0]["t"] - t_del) * 1000)
        g.until(lambda: ev("/hook2", "sandbox.deleted"), 30, 1, "sandbox.deleted at the PATCHed hook")
        time.sleep(2)

        for rec in [ping, created[0], stopped[0], deleted[0]]:
            env = envelope(rec) or {}
            if not sig_ok(rec, secret):
                raise Fail(f"{rec['h'].get('x-pt-event')}: x-pt-signature does not verify with the hook's secret")
            if rec["h"].get("x-pt-delivery-webhook-id") != w1:
                raise Fail(f"{rec['h'].get('x-pt-event')}: x-pt-delivery-webhook-id {rec['h'].get('x-pt-delivery-webhook-id')!r} != {w1}")
            if set(env) < {"event", "org_id", "ts", "data"} or env.get("event") != rec["h"].get("x-pt-event") or env.get("org_id") != me["orgId"]:
                raise Fail(f"envelope of {rec['h'].get('x-pt-event')}: keys {sorted(env)}, org {env.get('org_id')}")
        d = envelope(created[0])["data"]
        missing = [f for f in ("sandbox_id", "host_id", "template", "cpu", "ram_mb", "disk_gb", "via") if f not in d]
        if missing or d.get("via") not in ("restore", "cold-boot"):
            raise Fail(f"sandbox.created data lacks {missing} or via={d.get('via')!r}")
        for rec in [r for r in rcv.records() if r["path"].startswith(f"/hook2/{tag}")]:
            if not sig_ok(rec, secret2):
                raise Fail("hook2's delivery does not verify with its generated secret")
            if rec["h"].get("x-pt-event") != "sandbox.deleted":
                raise Fail(f"hook2 subscribes to sandbox.deleted only but got {rec['h'].get('x-pt-event')}")
        dup = [r for r in ev("/hook1", "sandbox.created")]
        if len(dup) > 1:
            ctx.note(f"sandbox.created delivered {len(dup)} times")

        # Found by id across pages, not in the newest 50: hook1 gets every sandbox event of the org the parallel
        # checks share (find_delivery). Waits out one retry, and a retry is noted.
        took, page = wait_ping_success(ctx, w1, dlv)
        rows = page["rows"] + [took]
        if took.get("attempt"):
            ctx.note(f"the ping was recorded as success on retry {took['attempt']}, not the first attempt")
        code, b, _ = call(ctx, "GET", f"/v1/webhooks/{w1}/deliveries?status=success&limit=50")
        expect(code, b, 200, "GET deliveries ?status=success")
        if any(r.get("status") != "success" for r in b.get("rows", [])):
            raise Fail("?status=success returned other statuses")
        if secret in json.dumps(rows):
            raise Fail("the deliveries list carries the signing secret")
        code, r, _ = call(ctx, "POST", f"/v1/webhooks/{w1}/deliveries/{dlv}/retry", {})
        refusal(code, r, 404, "retry a successful delivery", None)

        code, d, _ = call(ctx, "DELETE", f"/v1/webhooks/{w1}")
        expect(code, d, 200, "DELETE /v1/webhooks/{id}")
        for m, p, body in (("GET", f"/v1/webhooks/{w1}/deliveries", None), ("POST", f"/v1/webhooks/{w1}/test", {}),
                           ("PATCH", f"/v1/webhooks/{w1}", {"enabled": False}), ("DELETE", f"/v1/webhooks/{w1}", None)):
            code, d, _ = call(ctx, m, p, body)
            refusal(code, d, 404, f"{m} a deleted webhook", None)


@check("webhooks.failed_delivery_retried", "webhooks")
def webhooks_retry(ctx):
    """A hook whose endpoint answers 500 records the delivery failed (response_code 500);
    once the endpoint is fixed (PATCH url), a manual retry re-delivers it, signed, and the
    row turns success; unknown delivery ids are 404."""
    mutating(ctx)
    with Undo(ctx) as undo:
        # The light tier sweeps too: a hook a killed run left behind fails every sandbox.deleted of the org, and
        # the heavy check that also sweeps never runs while this one fails.
        sweep_webhooks(ctx)
        rcv = Receiver(ctx)
        tag = f"{TMP}-{ctx.run_id}"
        secret = hide("giga-" + pysecrets.token_hex(16))
        wid, _, _ = new_webhook(ctx, undo, rcv.at(f"fail/{tag}"), ["sandbox.deleted"], secret)
        code, t, _ = call(ctx, "POST", f"/v1/webhooks/{wid}/test", {})
        expect(code, t, 202, "POST test")
        dlv = t["delivery_id"]

        # By id across pages (find_delivery): this hook gets every sandbox.deleted of the org the parallel checks
        # share, each failing 500 at fail/, so under load the ping is soon below the newest 10 (or 50) rows.
        def row():
            r, _ = find_delivery(ctx, wid, dlv)
            return r if isinstance(r, dict) else None
        failed = g.until(lambda: (lambda r: r if r and r.get("status") in ("failed", "dead_letter") else None)(row()), 30, 1,
                         "the delivery recorded as failed")
        if failed.get("response_code") != 500:
            raise Fail(f"failed delivery response_code {failed.get('response_code')!r}, wanted 500")
        listed, _ = find_delivery(ctx, wid, dlv, status="failed")
        if isinstance(listed, str):
            raise Fail(f"GET deliveries ?status=failed: {listed}")
        if listed is None:
            raise Fail("?status=failed does not list the failed delivery")
        if not [r for r in rcv.records() if r["path"].startswith(f"/fail/{tag}")]:
            raise Fail("the receiver never saw the first (failing) attempt")

        code, p, _ = call(ctx, "PATCH", f"/v1/webhooks/{wid}", {"url": rcv.at(f"fixed/{tag}")})
        expect(code, p, 200, "PATCH url")
        t0 = time.time()
        code, r, _ = call(ctx, "POST", f"/v1/webhooks/{wid}/deliveries/{dlv}/retry", {})
        expect(code, r, 200, "POST deliveries/{id}/retry")
        if r.get("status") != "failed" or not r.get("next_retry_at"):
            raise Fail(f"retry response: {show(r)}")
        # This delivery by its id: the org's other deletes reach fixed/ too, first-hand and from the retry loop.
        got = g.until(lambda: [x for x in rcv.records() if x["path"].startswith(f"/fixed/{tag}")
                               and x["h"].get("x-pt-delivery-id") == dlv], 90, 2,
                      "the retried delivery at the fixed URL")
        ctx.time("manual_retry_redelivery", (got[0]["t"] - t0) * 1000)
        if not sig_ok(got[0], secret):
            raise Fail("the retried delivery's signature does not verify")
        g.until(lambda: (row() or {}).get("status") == "success", 30, 1, "the retried delivery recorded as success")
        code, r, _ = call(ctx, "POST", f"/v1/webhooks/{wid}/deliveries/dlv_giga_nonexistent/retry", {})
        refusal(code, r, 404, "retry an unknown delivery", None)


@check("webhooks.create_validation", "webhooks")
def webhooks_validation(ctx):
    """Create/PATCH refuse a non-URL, private/loopback/link-local targets, a short secret,
    an unknown or wildcard event and an empty PATCH: 4xx, never 5xx, nothing created."""
    mutating(ctx)
    cases = [({"url": "not a url"}, "url"), ({"url": "http://127.0.0.1:9/x"}, "loopback"),
             ({"url": "http://169.254.169.254/latest/meta-data"}, "metadata"), ({"url": "http://10.0.0.1/x"}, "private"),
             ({"url": "http://[::1]/x"}, "v6 loopback"), ({"url": "ftp://example.com/x"}, "scheme"),
             ({"url": "https://example.com/giga", "secret": "short"}, "short secret"),
             ({"url": "https://example.com/giga", "events": ["sandbox.*"]}, "pattern event"),
             ({"url": "https://example.com/giga", "events": ["sandbox.exploded"]}, "unknown event"),
             ({"url": "https://example.com/giga", "events": []}, "no events")]
    made = []
    for body, what in cases:
        code, b, _ = call(ctx, "POST", "/v1/webhooks", body)
        if code == 201:
            made.append(b.get("id"))
            call(ctx, "DELETE", f"/v1/webhooks/{b.get('id')}", record=False)
        refusal(code, b, 400, f"create webhook ({what})", None)
    if made:
        raise Fail(f"invalid webhooks were created (deleted again): {made}")
    with Undo(ctx) as undo:
        wid, _, _ = new_webhook(ctx, undo, f"https://example.com/{TMP}-{ctx.run_id}", ["sandbox.deleted"])
        for body, what in (({}, "empty"), ({"url": "http://127.0.0.1/x"}, "loopback url"), ({"events": ["nope"]}, "bad event")):
            code, b, _ = call(ctx, "PATCH", f"/v1/webhooks/{wid}", body)
            refusal(code, b, 400, f"PATCH webhook ({what})", None)
        code, b, _ = call(ctx, "PATCH", f"/v1/webhooks/{wid}", {"enabled": False})
        expect(code, b, 200, "PATCH enabled=false")
        if b.get("enabled") is not False:
            raise Fail(f"PATCH enabled=false not applied: {show(b)}")
    code, b, _ = call(ctx, "DELETE", "/v1/webhooks/wh_01GIGAGIGAGIGAGIGAGIGAGIGA")
    refusal(code, b, 404, "DELETE an unknown webhook", None)


# ================================================================== workers ==

def multipart(fields):
    """fields: [(name, filename|None, content_type, bytes)] -> (body, content type)."""
    boundary = "giga" + pysecrets.token_hex(12)
    out = b""
    for name, fname, ctype, data in fields:
        disp = f'form-data; name="{name}"' + (f'; filename="{fname}"' if fname else "")
        out += f"--{boundary}\r\nContent-Disposition: {disp}\r\nContent-Type: {ctype}\r\n\r\n".encode() + data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return out, f"multipart/form-data; boundary={boundary}"


WORKER = "giga-eval-worker"


def upload_worker(ctx, variant, manifest=None, key=None, name=WORKER):
    bundle = f"// giga eval worker variant {variant}\nexport default {{ fetch() {{ return new Response('giga {variant}'); }} }};\n".encode()
    man = manifest or {"script_name": name, "main_module": "worker.js"}
    body, ctype = multipart([("bundle", "worker.js", "application/javascript", bundle),
                             ("manifest", None, "application/json", json.dumps(man).encode())])
    return call(ctx, "POST", f"/v1/workers/{name}/versions", data=body, headers={"Content-Type": ctype}, key=key)


def workers_on(ctx, key=None):
    """Workers are granted per org: features.cellRuntimeEnabled is the answer."""
    code, me, _ = call(ctx, "GET", "/v1/auth/me", key=key)
    expect(code, me, 200, "GET /v1/auth/me")
    return (me.get("features") or {}).get("cellRuntimeEnabled") is True


def require_workers(ctx):
    if not workers_on(ctx):
        raise Skip("workers: not enabled for this org")


@check("workers.org_flag_contract", "workers")
def workers_org_flag(ctx):
    """One answer for one org, on or off: features.cellRuntimeEnabled, /v1/workers,
    /v1/runtimes, the template list and a cell create all agree."""
    on = workers_on(ctx)
    code, b, _ = call(ctx, "GET", "/v1/workers")
    rt = expect(*call(ctx, "GET", "/v1/runtimes")[:2], 200, "GET /v1/runtimes")
    listed = any(r.get("key") == "cell" for r in rt.get("runtimes", []))
    tpl = expect(*call(ctx, "GET", "/v1/templates?name=pt-celld")[:2], 200, "GET /v1/templates?name=pt-celld")
    if on:
        if code != 200 and not (code == 503 and has_code(b) and b["code"] == "storage_unconfigured"):
            raise Fail(f"Workers on for this org, GET /v1/workers answered {code}: {show(b)}")
        if not listed:
            raise Fail("Workers on for this org, GET /v1/runtimes leaves `cell` out")
        return
    if code != 404 or not has_code(b) or b["code"] != "not_found":
        raise Fail(f"Workers off for this org, GET /v1/workers answered {code}: {show(b)}")
    if listed:
        raise Fail("Workers off for this org, GET /v1/runtimes lists `cell`")
    if tpl:
        raise Fail(f"Workers off for this org, the template list shows pt-celld: {show(tpl)}")
    mutating(ctx)
    code, c, _ = call(ctx, "POST", "/v1/sandboxes", {"runtime": "cell", "worker": "giga-flag-probe"})
    if code in (200, 201) and isinstance(c, dict) and c.get("id"):
        call(ctx, "DELETE", f"/v1/sandboxes/{c['id']}")
    if code != 501 or not has_code(c) or c["code"] != "runtime_not_enabled":
        raise Fail(f"Workers off for this org, a cell create answered {code}: {show(c)}")


@check("workers.celld_internal_port_refused", "workers")
def workers_celld_internal_port(ctx):
    """celld's internal listener (8090, 8091 for a second node) serves the peer protocol
    and an operator API that authenticates no one (/do/<id>, /shutdown, /evict). It is
    never exposed: an inline expose of either port on a cell create is refused with
    celld_internal_port before anything is created, whatever else the expose list holds."""
    require_workers(ctx)
    mutating(ctx)  # a regression would create a real cell
    for ports in ([8090], [8080, 8091]):
        body = {"runtime": "cell", "worker": "giga-port-probe", "template": "pt-celld",
                "expose": [{"port": p} for p in ports]}
        code, b, _ = call(ctx, "POST", "/v1/sandboxes", body)
        if code in (200, 201) and isinstance(b, dict) and b.get("id"):
            call(ctx, "DELETE", f"/v1/sandboxes/{b['id']}")
        refusal(code, b, 400, f"a cell create exposing {ports}", "celld_internal_port")


@check("workers.cell_no_guest_access", "workers")
def workers_cell_no_guest_access(ctx):
    """A cell is a node of a Worker, not a shell. For every caller: a background process in it
    and SSH keys installed in it are 501 runtime_capability_unsupported (exec, files), and a
    cell create carrying ssh_keys is 400 before anything is created. Its log, the Worker's
    console output, needs a full-access key as /v1/workers does: a sandboxes:read key gets 403
    insufficient_scope. Before #3440, POST /:id/processes ran commands as root inside the
    runner, where celld's operator token is in its environment."""
    require_workers(ctx)
    mutating(ctx)  # a regression would run a command inside a real cell
    key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl giga"
    with Undo(ctx) as undo:
        code, b, _ = call(ctx, "POST", "/v1/sandboxes", {"runtime": "cell", "worker": "giga-guest-probe",
                                                         "template": "pt-celld", "ssh_keys": [key]})
        if code in (200, 201) and isinstance(b, dict) and b.get("id"):
            call(ctx, "DELETE", f"/v1/sandboxes/{b['id']}", record=False)
        refusal(code, b, 400, "a cell create with ssh_keys", "runtime_capability_unsupported")
        # The gates read the row, so the cell need not finish booting.
        code, c, _ = call(ctx, "POST", "/v1/sandboxes", {"runtime": "cell", "worker": "giga-guest-probe", "template": "pt-celld"})
        if code == 503:
            raise Skip(f"no room for a cell here: {show(c)}")
        # The load lane turns Workers on but has no pt-celld runner (2026-11-18: 404 here
        # failed #3583's lane run). The ssh_keys refusal above is proven by then.
        if code == 404 and has_code(c) and c["code"] == "template_not_found":
            raise Skip(f"no pt-celld runner here (ssh_keys refusal checked): {show(c)}")
        if code not in (200, 201) or not isinstance(c, dict) or not c.get("id"):
            raise Fail(f"a cell create -> HTTP {code}: {show(c)}")
        sid = c["id"]
        undo.add(f"delete {sid}", lambda: call(ctx, "DELETE", f"/v1/sandboxes/{sid}", record=False))
        for path, body, cap in (("processes", {"cmd": ["cat", "/proc/1/environ"]}, "exec"),
                                ("ssh-keys", {"keys": [key]}, "files")):
            code, r, _ = call(ctx, "POST", f"/v1/sandboxes/{sid}/{path}", body)
            # 501 like every runtime capability refusal, so not refusal(): it reads any 5xx as a server error.
            expect(code, r, 501, f"POST /v1/sandboxes/<cell>/{path}")
            if not has_code(r) or r["code"] != "runtime_capability_unsupported" or r.get("capability") != cap:
                raise Fail(f"POST /v1/sandboxes/<cell>/{path} -> 501 but {show(r)}, wanted runtime_capability_unsupported / {cap}")
        _, tok, _, _ = mint(ctx, undo, "cell-log", scopes=["sandboxes:read"])
        code, r, _ = call(ctx, "GET", f"/v1/sandboxes/{sid}/logs", key=tok)
        refusal(code, r, 403, "a sandboxes:read key reading a cell's log", "insufficient_scope")


@check("workers.cell_recreate_contract", "workers")
def workers_cell_recreate(ctx):
    """POST /v1/sandboxes/:id/recreate boots a stopped CELL again from the runner template a
    new cell would get, under the same id: a cell's disk is a cache, so this is how a celld fix
    reaches a cell that exists. On anything else it must refuse and change nothing: an unknown
    id is 404 sandbox_not_found, and a microVM is 501 runtime_capability_unsupported
    (capability recreate), because a microVM's disk is its data. The refused microVM keeps its
    state and its template. Independent of the Workers grant: the refusal comes first."""
    mutating(ctx)
    code, b, _ = call(ctx, "POST", "/v1/sandboxes/sbx_00000000000000000000000000/recreate")
    refusal(code, b, 404, "a recreate of a sandbox that does not exist", "sandbox_not_found")
    sid, _ = ctx.create()
    before = expect(*call(ctx, "GET", f"/v1/sandboxes/{sid}")[:2], 200, f"GET /v1/sandboxes/{sid}")
    code, b, _ = call(ctx, "POST", f"/v1/sandboxes/{sid}/recreate")
    # 501 like every runtime capability refusal (runtimeGate.ts), so not refusal(): that
    # helper reads any 5xx as a server error.
    expect(code, b, 501, "a recreate of a microVM")
    if not has_code(b) or b["code"] != "runtime_capability_unsupported":
        raise Fail(f"a recreate of a microVM -> 501 code={(b or {}).get('code') if isinstance(b, dict) else None!r}, wanted 'runtime_capability_unsupported'")
    if b.get("capability") != "recreate":
        raise Fail(f"a recreate of a microVM was refused for capability {b.get('capability')!r}, not 'recreate': {show(b)}")
    after = expect(*call(ctx, "GET", f"/v1/sandboxes/{sid}")[:2], 200, f"GET /v1/sandboxes/{sid}")
    for k in ("state", "template_id"):
        if after.get(k) != before.get(k):
            raise Fail(f"a refused recreate changed the microVM's {k}: {before.get(k)!r} -> {after.get(k)!r}")


@check("workers.read_contract", "workers")
def workers_reads(ctx):
    """List, get and versions agree: each listed worker's version is the one GET reports
    active, exactly one version is active; unknown name 404, bad name 400 (machine codes)."""
    require_workers(ctx)
    code, b, ms = call(ctx, "GET", "/v1/workers")
    if code == 503 and has_code(b) and b["code"] == "storage_unconfigured":
        raise Skip("workers: object storage is not configured here")
    expect(code, b, 200, "GET /v1/workers")
    ctx.time("workers_list", ms)
    ws = b.get("workers", [])
    for w in ws[:4]:
        if not all(k in w for k in ("name", "script_name", "version", "cells")):
            raise Fail(f"worker row lacks fields: {show(w)}")
        code, one, _ = call(ctx, "GET", f"/v1/workers/{w['name']}")
        expect(code, one, 200, f"GET /v1/workers/{w['name']}")
        if one.get("version") != w["version"] and w["version"]:
            raise Fail(f"{w['name']}: list says version {w['version']}, GET says {one.get('version')}")
        code, vs, _ = call(ctx, "GET", f"/v1/workers/{w['name']}/versions")
        expect(code, vs, 200, f"GET /v1/workers/{w['name']}/versions")
        act = [v for v in vs.get("versions", []) if v.get("active")]
        if w["version"] and (len(act) != 1 or act[0].get("version") != vs.get("active")):
            raise Fail(f"{w['name']}: {len(act)} active versions; active={vs.get('active')!r}")
    for p, want, wc in ((f"/v1/workers/giga-no-such-worker-{ctx.run_id.lower()[-6:]}", 404, "not_found"),
                        ("/v1/workers/Bad_Name", 400, "bad_request"),
                        ("/v1/workers/Bad_Name/versions", 400, "bad_request")):
        code, b, _ = call(ctx, "GET", p)
        refusal(code, b, want, f"GET {p}", wc)


@check("workers.deploy_version_and_activate", "workers")
def workers_deploy(ctx):
    """Upload two bundles of one worker (content-addressed: re-uploading is idempotent),
    activate one then the other: GET and versions follow; a changed manifest on the same
    bundle 409; bad manifest/version/name 400; unknown version 404."""
    mutating(ctx)
    require_workers(ctx)
    code, a, ms = upload_worker(ctx, "A")
    if code == 503 and has_code(a) and a["code"] == "storage_unconfigured":
        raise Skip("workers: object storage is not configured here")
    expect(code, a, 201, "POST /v1/workers/{name}/versions (A)")
    ctx.time("worker_upload", ms)
    code, a2, _ = upload_worker(ctx, "A")
    expect(code, a2, 201, "re-upload the same bundle")
    if a2.get("version") != a.get("version"):
        raise Fail(f"the same bundle got two versions {a.get('version')} / {a2.get('version')}")
    code, bv, _ = upload_worker(ctx, "B")
    expect(code, bv, 201, "upload bundle B")
    if bv.get("version") == a.get("version"):
        raise Fail("two different bundles share a version")
    for v in (a["version"], bv["version"]):
        code, r, ms = call(ctx, "POST", f"/v1/workers/{WORKER}/activate", {"version": v})
        expect(code, r, 200, f"activate {v}")
        ctx.time("worker_activate", ms)
        code, one, _ = call(ctx, "GET", f"/v1/workers/{WORKER}")
        expect(code, one, 200, "GET the worker")
        if one.get("version") != v:
            raise Fail(f"after activating {v}, GET reports {one.get('version')}")
        code, vs, _ = call(ctx, "GET", f"/v1/workers/{WORKER}/versions")
        if vs.get("active") != v or {x["version"] for x in vs.get("versions", [])} < {a["version"], bv["version"]}:
            raise Fail(f"versions after activating {v}: active={vs.get('active')}")
    code, c, _ = upload_worker(ctx, "A", manifest={"script_name": WORKER, "main_module": "other.js"})
    refusal(code, c, 409, "same bundle, different manifest", "version_manifest_conflict")
    code, c, _ = upload_worker(ctx, "A", manifest={"script_name": "Bad Name", "main_module": "worker.js"})
    refusal(code, c, 400, "manifest with a bad script_name", "bad_request")
    code, c, _ = upload_worker(ctx, "A", manifest={"script_name": WORKER, "main_module": "manifest.json"})
    refusal(code, c, 400, "manifest naming manifest.json as main", "bad_request")
    body, ctype = multipart([("manifest", None, "application/json", b'{"script_name":"x","main_module":"w.js"}')])
    code, c, _ = call(ctx, "POST", f"/v1/workers/{WORKER}/versions", data=body, headers={"Content-Type": ctype})
    refusal(code, c, 400, "upload without a bundle", "bad_request")
    for body, want, wc in (({"version": "nothex"}, 400, "bad_request"), ({"version": "0123456789abcdef"}, 404, "not_found")):
        code, c, _ = call(ctx, "POST", f"/v1/workers/{WORKER}/activate", body)
        refusal(code, c, want, f"activate {body['version']}", wc)
    code, c, _ = call(ctx, "POST", "/v1/workers/Bad_Name/activate", {"version": a["version"]})
    refusal(code, c, 400, "activate a bad worker name", "bad_request")


# ================================================================== billing ==

@check("billing.reads_consistent", "billing", needs=("user_token",))
def billing_reads(ctx):
    """Every billing read answers 200 in its documented shape, and the numbers agree:
    balance_usd = balance_micros/1e6, credit packs never credit less than they cost,
    tier limits match the org quota, the caller is in user-limits, list pages are sane."""
    acct = expect(*call(ctx, "GET", "/v1/billing/account")[:2], 200, "GET /v1/billing/account")
    if abs(acct.get("balance_usd", 0) - acct.get("balance_micros", 0) / 1e6) > 0.01:
        raise Fail(f"balance_usd {acct.get('balance_usd')} != balance_micros/1e6 {acct.get('balance_micros', 0) / 1e6}")
    packs = expect(*call(ctx, "GET", "/v1/billing/credit-packs")[:2], 200, "GET credit-packs")
    for p in packs.get("packs", []):
        if p.get("credit_usd", 0) < p.get("usd", 0):
            raise Fail(f"credit pack {p.get('id')} credits {p.get('credit_usd')} for {p.get('usd')}")
    tier = expect(*call(ctx, "GET", "/v1/billing/tier")[:2], 200, "GET /v1/billing/tier")
    quota = expect(*call(ctx, "GET", "/v1/auth/orgs/quota")[:2], 200, "GET quota")
    tl, ps = tier.get("limits") or {}, quota.get("perSandbox") or {}
    for a, b in (("maxCpu", "maxCpu"), ("maxRamMb", "maxRamMb"), ("maxDiskGb", "maxDiskGb")):
        if tl.get(a) is not None and ps.get(b) is not None and tl[a] != ps[b]:
            ctx.note(f"tier.limits.{a}={tl[a]} vs quota.perSandbox.{b}={ps[b]}")
    lim = expect(*call(ctx, "GET", "/v1/billing/limits")[:2], 200, "GET /v1/billing/limits")
    if lim.get("period_spend_usd", 0) < 0:
        raise Fail(f"negative period spend {lim.get('period_spend_usd')}")
    me = whoami(ctx)
    ul = expect(*call(ctx, "GET", "/v1/billing/user-limits")[:2], 200, "GET user-limits")
    if not any(m.get("user_id") == me["userId"] for m in ul.get("members", [])):
        raise Fail("user-limits does not list the caller")
    for p, key in (("/v1/billing/ledger?limit=5", "ledger"), ("/v1/billing/charges?limit=5", "charges"),
                   ("/v1/billing/invoices?limit=5", "invoices"), ("/v1/billing/orders", "orders"),
                   ("/v1/billing/payment-methods", "payment_methods"), ("/v1/billing/promotions/redemptions", "redemptions")):
        code, b, ms = call(ctx, "GET", p)
        expect(code, b, 200, f"GET {p}")
        ctx.time("billing_read", ms)
        if not isinstance(b.get(key), list):
            raise Fail(f"GET {p} lacks a {key} list: {show(b)}")
        if "limit=5" in p and len(b[key]) > 5:
            raise Fail(f"GET {p} returned {len(b[key])} rows")
    vu = expect(*call(ctx, "GET", "/v1/billing/volume-usage")[:2], 200, "GET volume-usage")
    if vu.get("total_debited_micros", 0) + vu.get("total_pending_micros", 0) > vu.get("total_metered_micros", 0) + 1:
        raise Fail(f"volume-usage debited+pending > metered: {show(vu)}")
    code, b, _ = call(ctx, "GET", "/v1/billing/checkout-session/cs_giga_nonexistent")
    if code >= 500:
        raise Fail(f"checkout-session for an unknown id -> {code}")
    if code == 200 and isinstance(b, dict) and b.get("state") in ("paid", "complete", "succeeded"):
        raise Fail(f"an unknown checkout session reports {b.get('state')!r}")
    since = int((time.time() - 3 * 86400) * 1000)
    tot = expect(*call(ctx, "GET", f"/v1/billing/usage?since_ms={since}")[:2], 200, "GET usage")
    s = sum(v.get("micros", 0) for v in tot.get("by_event", {}).values())
    if abs(s - tot.get("total_micros", s)) > 1000:
        raise Fail(f"usage by_event sums to {s} micros, total_micros says {tot.get('total_micros')}")


@check("billing.usage_tracks_a_run", "billing", cost="heavy")
def billing_usage(ctx):
    """Run a sandbox ~150 s: within the documented 60 s sampling, usage?group=sandbox
    shows it with RAM GiB-hours matching its size x lifetime, and nothing accrues after
    delete (per-sandbox numbers frozen two samples later)."""
    since = int(time.time() * 1000) - 60_000
    cpu, ram, disk = ctx.t.shape
    sid, _ = ctx.create(metadata={"giga_purpose": "billing"})
    t0 = time.time()
    ctx.exec(sid, "timeout 30 sh -c 'while :; do :; done' || true", check_rc=False, timeout_ms=60000)
    time.sleep(max(0.0, 150 - (time.time() - t0)))
    ctx.delete(sid)
    ctx.sandboxes.remove(sid)
    lived = time.time() - t0

    def row():
        c, b, _ = call(ctx, "GET", f"/v1/billing/usage?group=sandbox&since_ms={since}&limit=1000", record=False)
        return next((r for r in (b or {}).get("by_sandbox", []) if r.get("sandbox_id") == sid), None) if c == 200 else None
    t1 = clock()
    r = g.until(lambda: (lambda x: x if x and x.get("ram_gb_hours", 0) > 0 else None)(row()), 240, 10,
                "the sandbox in usage?group=sandbox")
    ctx.time("usage_visible_after_delete", (clock() - t1) * 1000)
    call(ctx, "GET", f"/v1/billing/usage?group=sandbox&since_ms={since}&limit=5")
    want = ram / 1024 * lived / 3600
    ctx.metric("ram_gb_hours", r.get("ram_gb_hours"))
    ctx.metric("ram_gb_hours_expected", round(want, 5))
    if not (want - ram / 1024 * 120 / 3600) <= r["ram_gb_hours"] <= (want + ram / 1024 * 120 / 3600):
        # sampling is per 60 s, so the metered life is within two samples of the wall life
        g.until(lambda: (lambda x: x and abs(x["ram_gb_hours"] - want) <= ram / 1024 * 120 / 3600)(row()), 150, 15,
                f"ram_gb_hours ~{want:.4f} (±2 samples; have {r['ram_gb_hours']})")
        r = row()
    time.sleep(130)
    r2 = row()
    if r2 and r2.get("ram_gb_hours", 0) > r["ram_gb_hours"] + ram / 1024 * 60 / 3600:
        raise Fail(f"usage kept accruing after delete: {r['ram_gb_hours']} -> {r2['ram_gb_hours']} GiB-h")
    if r2 and r2.get("cost_usd", 0) < 0:
        raise Fail(f"negative cost {r2.get('cost_usd')}")
    code, series, _ = call(ctx, "GET", f"/v1/billing/usage?series=hour&since_ms={since}")
    expect(code, series, 200, "GET usage?series=hour")
    if not isinstance(series.get("points"), list):
        raise Fail(f"series=hour has no points: {show(series)}")


@check("billing.stopped_box_disk_keeps_billing", "billing", cost="heavy")
def stopped_box_disk_keeps_billing(ctx):
    """A stopped box keeps billing its disk across the reconciler's parked-segment pass (#3359).
    That pass closes the open segments of boxes parked in a state the sampler does not bill
    (failed-start, a wedged archiving), every BILLING_NET_EVERY_MS (300 s). A stopped box is
    billed for its disk, so a pass that took it for a parked one would stop its storage line.
    Stops a box, reads its disk GiB-hours, waits past one pass, and reads them again: they keep
    growing at about disk x elapsed."""
    since = int(time.time() * 1000) - 60_000
    cpu, ram, disk = ctx.t.shape
    sid, _ = ctx.create(metadata={"giga_purpose": "billing-stopped-disk"})
    code, b, _ = call(ctx, "POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"stop {sid} -> HTTP {code}: {show(b)}")
    ctx.wait_state(sid, {"stopped"}, timeout=180, step=1)

    def disk_h():
        c, body, _ = call(ctx, "GET", f"/v1/billing/usage?group=sandbox&since_ms={since}&limit=1000", record=False)
        row = next((r for r in (body or {}).get("by_sandbox", []) if r.get("sandbox_id") == sid), None) if c == 200 else None
        return float((row or {}).get("disk_gb_hours") or 0)
    try:
        d1 = g.until(lambda: (lambda x: [x] if x > 0 else None)(disk_h()), 240, 10, "the stopped box's disk in usage?group=sandbox")[0]
    except Fail:
        raise Skip("no disk GiB-hours for a stopped box within 240 s: storage billing is off on this target")
    t1 = time.time()
    time.sleep(330)   # past one parked-segment pass (BILLING_NET_EVERY_MS = 300 s)
    want = disk * (time.time() - t1) / 3600
    d2 = g.until(lambda: (lambda x: [x] if x - d1 >= 0.5 * want else None)(disk_h()), 180, 15,
                 f"disk GiB-hours to keep growing after the pass (had {d1:.5f}, want +{want:.5f})")[0]
    ctx.metric("disk_gb_hours_growth", round(d2 - d1, 5))
    ctx.metric("disk_gb_hours_expected", round(want, 5))
    ctx.delete(sid)
    ctx.sandboxes.remove(sid)


@check("billing.limits_roundtrip", "billing", needs=("user_token",))
def billing_limits(ctx):
    """PUT /limits and /user-limits/{me} with the values already stored is a no-op that
    reads back identically; invalid amounts are 400 with a code; an unknown user 404."""
    mutating(ctx)
    cur = expect(*call(ctx, "GET", "/v1/billing/limits")[:2], 200, "GET limits")
    body = {"usage_limit_usd": cur.get("usage_limit_usd"), "usage_alert_usd": cur.get("usage_alert_usd")}
    code, b, _ = call(ctx, "PUT", "/v1/billing/limits", body)
    expect(code, b, 200, "PUT /v1/billing/limits (same values)")
    after = expect(*call(ctx, "GET", "/v1/billing/limits")[:2], 200, "GET limits")
    if (after.get("usage_limit_usd"), after.get("usage_alert_usd")) != (body["usage_limit_usd"], body["usage_alert_usd"]):
        raise Fail(f"limits changed by a same-value PUT: {show(body)} -> {show(after)}")
    for bad in ({"usage_limit_usd": -5}, {"usage_alert_usd": -1}, {"usage_limit_usd": "lots"}):
        code, b, _ = call(ctx, "PUT", "/v1/billing/limits", bad)
        refusal(code, b, 400, f"PUT limits {bad}", "bad_request")
    me = whoami(ctx)
    ul = expect(*call(ctx, "GET", "/v1/billing/user-limits")[:2], 200, "GET user-limits")
    mine = next((m for m in ul.get("members", []) if m.get("user_id") == me["userId"]), None)
    if mine is None:
        raise Fail("user-limits does not list the caller")
    code, b, _ = call(ctx, "PUT", f"/v1/billing/user-limits/{me['userId']}", {"limit_usd": mine.get("limit_usd")})
    expect(code, b, 200, "PUT user-limits/{me} (same value)")
    ul2 = expect(*call(ctx, "GET", "/v1/billing/user-limits")[:2], 200, "GET user-limits")
    mine2 = next((m for m in ul2.get("members", []) if m.get("user_id") == me["userId"]), {})
    if mine2.get("limit_usd") != mine.get("limit_usd"):
        raise Fail(f"my limit changed by a same-value PUT: {mine.get('limit_usd')} -> {mine2.get('limit_usd')}")
    code, b, _ = call(ctx, "PUT", "/v1/billing/user-limits/user_giga_nonexistent", {"limit_usd": 5})
    refusal(code, b, (400, 404), "PUT user-limits for a non-member", None)


UNCONFIGURED = ("unavailable", "billing_not_ready", "stripe_unconfigured", "payments_unconfigured")


@check("billing.mutations_refuse_cleanly", "billing")
def billing_mutations(ctx):
    """Every money-moving route refuses a bogus request with a 4xx and a machine code, never
    a 5xx, and creates nothing: checkout (unknown pack, absurd amount), auto-topup (invalid),
    payment-methods (unknown id), promotions (unknown code), Stripe webhook (unsigned)."""
    mutating(ctx)
    cases = [("POST", "/v1/billing/checkout", {"pack_id": "giga-no-such-pack"}),
             ("POST", "/v1/billing/checkout", {"amount_usd": -10}),
             ("POST", "/v1/billing/auto-topup", {"enabled": True, "threshold_usd": -1, "amount_usd": 0}),
             ("POST", "/v1/billing/payment-methods/pm_giga_nonexistent/default", {}),
             ("DELETE", "/v1/billing/payment-methods/pm_giga_nonexistent", None),
             ("POST", "/v1/billing/payment-methods/claim", {"setup_intent": "seti_giga_nonexistent"}),
             ("POST", "/v1/billing/promotions/redeem", {"code": f"GIGA-NOPE-{ctx.run_id[-6:]}"}),
             ("POST", "/v1/billing/promotions/redeem", {})]
    bad = []
    for m, p, body in cases:
        code, b, _ = call(ctx, m, p, body)
        if code == 503 and isinstance(b, dict) and b.get("code") in UNCONFIGURED:
            ctx.note(f"{m} {p}: {b['code']} (payments not configured here)")
        elif code in (200, 201, 202) or code >= 500 or code == 0:
            bad.append(f"{m} {p} {show(body, 50)} -> {code} {show(b, 100)}")
        elif not has_code(b):
            bad.append(f"{m} {p} {show(body, 50)} -> {code} without a machine code: {show(b, 100)}")
    code, body = g.raw(ctx, "POST", "/v1/billing/webhook/stripe", data=b'{"type":"checkout.session.completed"}',
                       headers={"Content-Type": "application/json"}, auth=False)
    ctx.calls.append(("POST", "/v1/billing/webhook/stripe", code))
    if code in (200, 201, 202) or code >= 500:
        bad.append(f"unsigned Stripe webhook -> {code} {body[:80]!r}")
    code, b, _ = call(ctx, "POST", "/v1/billing/payment-methods/sync", {})
    if (code >= 500 or code == 0) and not (code == 503 and isinstance(b, dict) and b.get("code") in UNCONFIGURED):
        bad.append(f"POST payment-methods/sync -> {code}")
    acct = expect(*call(ctx, "GET", "/v1/billing/account")[:2], 200, "GET account")
    if acct.get("billing_configured") is False:
        # setup mints a Stripe SetupIntent where payments are live; only where they are
        # off is it safe to call, and then it must refuse cleanly
        code, b, _ = call(ctx, "POST", "/v1/billing/payment-methods/setup", {})
        if code in (200, 201) or code == 0 or (code >= 500 and not (code == 503 and has_code(b))):
            bad.append(f"payment-methods/setup with payments unconfigured -> {code} {show(b, 100)}")
    else:
        ctx.note("payment-methods/setup not called: payments are configured here and it would create a SetupIntent")
    if bad:
        raise Fail("; ".join(bad)[:1200])
    ctx.metric("balance_micros", acct.get("balance_micros"))


# ============================================================ account reads ==

@check("account.platform_reads", "account", needs=("user_token",))
def platform_reads(ctx):
    """/v1/me, /v1/regions, /v1/runtimes, /v1/capacity, /v1/gpu/capacity answer in their
    documented shapes with self-consistent numbers (free <= total, one default runtime,
    no GPUs reported free where the org's gpu feature is off)."""
    me = whoami(ctx)
    for f in ("orgId", "userId", "orgRole"):
        if f not in me:
            raise Fail(f"/v1/me lacks {f}")
    code, rg, ms = call(ctx, "GET", "/v1/regions")
    expect(code, rg, 200, "GET /v1/regions")
    ctx.time("regions", ms)
    if not isinstance(rg, list) or not rg or not all(r.get("region") for r in rg):
        raise Fail(f"/v1/regions: {show(rg)}")
    code, rt, _ = call(ctx, "GET", "/v1/runtimes")
    expect(code, rt, 200, "GET /v1/runtimes")
    rts = rt.get("runtimes", [])
    if sum(1 for r in rts if r.get("isDefault")) != 1:
        raise Fail(f"{sum(1 for r in rts if r.get('isDefault'))} default runtimes, wanted exactly 1")
    code, cp, ms = call(ctx, "GET", "/v1/capacity")
    expect(code, cp, 200, "GET /v1/capacity")
    ctx.time("capacity", ms)
    for k in ("cpu", "ramMb", "diskGb"):
        v = cp.get(k) or {}
        if not (isinstance(v.get("free"), (int, float)) and isinstance(v.get("total"), (int, float))):
            raise Fail(f"capacity.{k}: {show(v)}")
        if v["free"] > v["total"] or v.get("maxOneHost", 0) > v["total"] or v["free"] < 0:
            raise Fail(f"capacity.{k} inconsistent: {show(v)}")
    code, gp, _ = call(ctx, "GET", "/v1/gpu/capacity")
    expect(code, gp, 200, "GET /v1/gpu/capacity")
    code, am, _ = call(ctx, "GET", "/v1/auth/me")
    if (am.get("features") or {}).get("gpuEnabled") is False and any(r.get("gpuAvailable") for r in rg) and not gp.get("gpuTotal"):
        raise Fail("a region advertises gpuAvailable while /v1/gpu/capacity reports none")


@check("account.capacity_predicts_placement", "account")
def capacity_predicts_placement(ctx):
    """When /v1/capacity says one host still fits this shape (maxOneHost >= cpu and RAM),
    a create of that shape is not refused for capacity. Read before and after a refusal,
    so a concurrent fill cannot fake the contradiction."""
    cpu, ram, _ = ctx.t.shape

    def fits():
        c, cp, _ = call(ctx, "GET", "/v1/capacity")
        expect(c, cp, 200, "GET /v1/capacity")
        return cp if (cp["cpu"]["maxOneHost"] >= cpu and cp["ramMb"]["maxOneHost"] >= ram) else None
    before = fits()
    if not before:
        raise Skip("capacity reports no host fits the light shape right now")
    body = {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": ctx.t.shape[2],
            "metadata": {"giga_run": ctx.run_id}}
    code, b, ms = call(ctx, "POST", "/v1/sandboxes", body, timeout=180, retry=False)
    if code in (200, 201, 202) and isinstance(b, dict) and b.get("id"):
        ctx.sandboxes.append(b["id"])
        ctx.created += 1
        ctx.time("create_when_capacity_says_fits", ms)
        return
    after = fits()
    if code == 503 and after:
        why = (b or {}).get("resource") or "unknown"
        raise Fail(f"/v1/capacity says one host fits {cpu}c/{ram}MB (ramMb.maxOneHost {before['ramMb']['maxOneHost']} before, "
                   f"{after['ramMb']['maxOneHost']} after) but create was refused 503 {show((b or {}).get('code'))} "
                   f"(short on {why}): capacity ignores the scheduler's allocation ratio")
    if code >= 500 or code == 0:
        raise Skip(f"create -> {code} and capacity changed meanwhile")
    raise Fail(f"create {cpu}c/{ram}MB -> {code}: {show(b)}")


# Per-host placement detail a capacity 503 or the org's audit row must never carry: the
# exclusion list, a host id, and the allocation counters that add up every tenant's usage.
_HOST_DETAIL_KEYS = ("excluded_hosts", "host_id", "ram_limit_mb", "ram_allocated_mb",
                     "cpu_allocated", "gpu_allocated", "gpu_total")
# The schema's ceiling for `gpus` (apps/api/src/api/sandboxes.ts). A request for more GPUs
# than any one host has is refused at placement on every deployment, whatever is free.
GPU_ASK = 8


def _host_detail(obj):
    """The first per-host detail key found anywhere in obj, or None."""
    text = json.dumps(obj, default=str)
    return next((k for k in _HOST_DETAIL_KEYS if f'"{k}"' in text), None)


# Answers that mean "try again": the light suite runs checks in parallel, so a create can meet
# the org's spawn rate, its in-flight cap or a busy control plane before it reaches placement.
_CREATE_RETRY_S = 90
# Answers that mean this org cannot provoke a capacity refusal at all (no GPU access, a plan or
# spend limit, creation off): the check cannot run here, which is a skip, not a product failure.
_CANNOT_PROVOKE = {"gpu_not_enabled", "spec_over_tier_cap", "insufficient_credits", "pool_exceeded",
                   "usage_limit_exceeded", "user_usage_limit_exceeded", "creation_disabled"}


def _answer(code, b):
    """HTTP status, error code and the first 200 characters of the body, for a Fail or Skip line."""
    err = b.get("code") if isinstance(b, dict) else None
    return f"HTTP {code} {err or '-'}: {show(b, 200)}"


def _transient(code, b):
    if code in (0, 429, 502, 504):
        return True
    return code == 503 and not (isinstance(b, dict) and b.get("code") == "capacity")


def _create(ctx, body, what):
    """POST /v1/sandboxes until a decisive answer, retrying transient ones with backoff for at most
    _CREATE_RETRY_S. A create that was placed is cleaned up and fails; one this org cannot get past
    (_CANNOT_PROVOKE) and one still transient at the deadline skip. Returns (code, body, ms)."""
    deadline, wait = time.time() + _CREATE_RETRY_S, 1.0
    while True:
        code, b, ms = call(ctx, "POST", "/v1/sandboxes", body, timeout=180, retry=False)
        if code in (200, 201, 202) and isinstance(b, dict) and b.get("id"):
            ctx.sandboxes.append(b["id"])
            raise Fail(f"{what} was placed ({b['id']}): wanted a capacity 503")
        if isinstance(b, dict) and b.get("code") in _CANNOT_PROVOKE:
            raise Skip(f"{what}: this org cannot provoke a capacity refusal: {_answer(code, b)}")
        if not _transient(code, b):
            return code, b, ms
        if time.time() + wait > deadline:
            raise Skip(f"{what}: no decisive answer within {_CREATE_RETRY_S}s, last {_answer(code, b)}")
        time.sleep(wait)
        wait = min(wait * 2, 10.0)


def _capacity_refusal(code, b, what):
    """A 503 code=capacity body naming the resource, with no per-host detail. Returns b."""
    if code != 503 or not isinstance(b, dict) or b.get("code") != "capacity":
        raise Fail(f"{what}: wanted a capacity 503, got {_answer(code, b)}")
    leak = _host_detail(b)
    if leak:
        raise Fail(f"{what}: the capacity 503 carries per-host placement detail ({leak}): {show(b)}")
    if not b.get("resource"):
        raise Fail(f"{what}: the capacity 503 does not name the resource that ran out: {show(b)}")
    return b


@check("account.capacity_refusal_hides_hosts", "account")
def capacity_refusal_hides_hosts(ctx):
    """A create no host can fit is refused 503 code=capacity naming the resource, and neither
    that body nor the org's own audit row for it lists fleet hosts or their counters
    (excluded_hosts, host IDs, allocation counters): those stay in the operator record.

    The refusal is provoked by an 8-GPU create, the schema's maximum: no host has that many,
    so placement refuses it on every deployment without filling anything and whatever else
    is free. Transient answers (429, a busy CP) are retried for a bounded time; an org that
    cannot get past the create (no GPU access, a plan limit) skips with the answer, and so
    does one still transient at the deadline. Any other answer fails with its status, code
    and body. A PR that names this check still fails on a skip (the bench). A create one shape past the
    roomiest host also runs when the plan's per-sandbox limits allow it; metric `paths` says
    which cases ran."""
    t_start = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 5))
    cpu, ram, disk = ctx.t.shape
    paths = {}

    # Primary: more GPUs than any host has.
    body = {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "gpus": GPU_ASK,
            "metadata": {"giga_run": ctx.run_id}}
    code, b, ms = _create(ctx, body, f"a {GPU_ASK}-GPU create")
    _capacity_refusal(code, b, f"a {GPU_ASK}-GPU create")
    if b.get("resource") != "gpu":
        raise Fail(f"a {GPU_ASK}-GPU create: resource {b.get('resource')!r}, wanted 'gpu': {_answer(code, b)}")
    ctx.time("gpu_refusal", ms)
    paths["gpu"] = "run"
    refusals = 1

    # Additional: one shape past the roomiest host, when the plan lets it reach placement.
    c, cp, _ = call(ctx, "GET", "/v1/capacity")
    expect(c, cp, 200, "GET /v1/capacity")
    one_ram, one_cpu = int(cp["ramMb"]["maxOneHost"]), int(cp["cpu"]["maxOneHost"])
    refused = []
    for scpu, sram in [(cpu, one_ram + 128), (cpu, one_ram + 1024), (one_cpu + 1, ram)]:
        body = {"template": ctx.t.template, "cpu": scpu, "ram_mb": sram, "disk_gb": disk,
                "metadata": {"giga_run": ctx.run_id}}
        code, b, _ = call(ctx, "POST", "/v1/sandboxes", body, timeout=180, retry=False)
        refused.append(f"{scpu}c/{sram}MB -> {code} {(b or {}).get('code') if isinstance(b, dict) else ''}".strip())
        paths["shape"] = "not run: refused before placement (" + "; ".join(refused) + ")"
        if code in (200, 201, 202) and isinstance(b, dict) and b.get("id"):
            ctx.sandboxes.append(b["id"])
            paths["shape"] = f"not run: {scpu}c/{sram}MB was admitted (capacity grew after the read)"
            break
        if code == 503 and isinstance(b, dict) and b.get("code") == "capacity":
            _capacity_refusal(code, b, f"a {scpu}c/{sram}MB create past the roomiest host")
            paths["shape"] = f"run: {scpu}c/{sram}MB refused, resource {b.get('resource')}"
            refusals += 1
            break
    ctx.metric("paths", paths)
    ctx.note(f"capacity_refusal_hides_hosts paths: {json.dumps(paths)}")

    # The org's own audit log carries each refusal without the per-host diagnosis.
    rows = []
    for _ in range(40):   # the audit write is fire-and-forget: allow it time to land under load
        code, au, _ = call(ctx, "GET", f"/v1/audit?action=sandbox.create.no_capacity&since={t_start}&limit=20")
        if code == 403:
            paths["audit"] = "not run: this key has no audit read"
            ctx.metric("paths", paths)
            return
        expect(code, au, 200, "GET /v1/audit?action=sandbox.create.no_capacity")
        rows = au.get("rows", []) or []
        if len(rows) >= refusals:
            break
        time.sleep(0.5)
    if not rows:
        raise Fail(f"/v1/audit has no sandbox.create.no_capacity row for the {GPU_ASK}-GPU refusal since {t_start} (20 s)")
    for r in rows:
        leak = _host_detail(r.get("metadata") or {})
        if leak:
            raise Fail(f"/v1/audit row {r.get('id')} hands the org the per-host diagnosis ({leak})")
    paths["audit"] = f"run: {len(rows)} row(s), no per-host detail"
    ctx.metric("paths", paths)


@check("audit.records_account_actions", "account", needs=("user_token",))
def audit_trail(ctx):
    """Minting and revoking a key land in /v1/audit at once (sync audit), attributed to
    the minting key, never carrying the token; filters (action, q, since) narrow;
    limit clamps to 200; a sandboxes:read key is refused."""
    mutating(ctx)
    t_start = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 5))
    with Undo(ctx) as undo:
        kid, tok, _, _ = mint(ctx, undo, "audit", scopes=["sandboxes:read"])
        call(ctx, "DELETE", f"/v1/auth/api-keys/{kid}")
        code, b, ms = call(ctx, "GET", f"/v1/audit?q={kid.lower()}&limit=10")
        expect(code, b, 200, "GET /v1/audit?q=")
        ctx.time("audit_query", ms)
        acts = {r.get("action") for r in b.get("rows", []) if r.get("resourceId") == kid}
        if not {"apikey.created", "apikey.revoked"} <= acts:
            raise Fail(f"audit for key {kid}: {sorted(acts)}, wanted apikey.created and apikey.revoked")
        row = next(r for r in b["rows"] if r.get("action") == "apikey.created" and r.get("resourceId") == kid)
        if tok in json.dumps(b):
            raise Fail("the audit log carries the minted token")
        code, am, _ = call(ctx, "GET", "/v1/auth/me")
        if row.get("apiKeyId") and row["apiKeyId"] != am.get("apiKeyId"):
            raise Fail(f"apikey.created attributed to {row['apiKeyId']}, not the minting key {am.get('apiKeyId')}")
        code, b, _ = call(ctx, "GET", f"/v1/audit?action=apikey.&since={t_start}&limit=50")
        expect(code, b, 200, "GET /v1/audit?action=&since=")
        if any(not str(r.get("action", "")).startswith("apikey.") for r in b.get("rows", [])):
            raise Fail("?action=apikey. returned other actions")
        if any((parse_ts(r.get("createdAt")) or 1e18) < parse_ts(t_start) - 1 for r in b.get("rows", [])):
            raise Fail("?since= returned older rows")
        code, b, _ = call(ctx, "GET", "/v1/audit?limit=500")
        expect(code, b, 200, "GET /v1/audit?limit=500")
        if len(b.get("rows", [])) > 200 or b.get("limit", 200) > 200:
            raise Fail(f"limit=500 not clamped: {len(b.get('rows', []))} rows, limit={b.get('limit')}")
        if b.get("total", 0) > len(b.get("rows", [])) and b.get("has_more") is not True:
            raise Fail("has_more is not true while total exceeds the page")
        kid2, tok2, _, _ = mint(ctx, undo, "audit-ro", scopes=["sandboxes:read"])
        code, b, _ = call(ctx, "GET", "/v1/audit?limit=1", key=tok2)
        refusal(code, b, 403, "a sandboxes:read key on /v1/audit", "insufficient_scope")


@check("audit.page_bounded", "account")
def audit_page_bounded(ctx):
    """A page of /v1/audit says whether its total is exact (total_exact), takes has_more
    from the page itself, and a burst of pages from one org answers 200 or 429
    rate_limited, never a 5xx (#2823: the count ran on the shared pool and held other
    tenants' reads for 5 s)."""
    code, b, _ = call(ctx, "GET", "/v1/audit?limit=1")
    if code == 403 and (b or {}).get("code") == "forbidden" and "owner/admin" in str((b or {}).get("error", "")):
        # The audit log is owner/admin only, and that refusal is the route's contract. A
        # target whose key is a plain member (live staging) cannot read a page at all; the
        # lane's admin key runs the rest.
        raise Skip("the target's key is not an org owner/admin: /v1/audit is owner/admin only")
    expect(code, b, 200, "GET /v1/audit?limit=1")
    if not isinstance(b.get("total_exact"), bool):
        raise Fail(f"no total_exact on an audit page: {show(b)}")
    rows, total = b.get("rows", []), b.get("total", 0)
    if b.get("total_exact") and b.get("has_more") != (len(rows) < total):
        raise Fail(f"exact total {total} with {len(rows)} row(s) but has_more={b.get('has_more')}")
    if total < len(rows):
        raise Fail(f"total {total} is below the {len(rows)} row(s) on the page")
    with ThreadPoolExecutor(max_workers=4) as pool:
        got = list(pool.map(lambda _: call(ctx, "GET", "/v1/audit?limit=50&action=sandbox.", retry=False), range(4)))
    for code, b, _ in got:
        if code == 429:
            if b.get("code") != "rate_limited":
                raise Fail(f"a 429 from /v1/audit without code rate_limited: {show(b)}")
        elif code != 200:
            raise Fail(f"a burst of audit pages answered {code}: {show(b)}")


# ============================================================ error contract ==

@check("errors.account_routes_machine_codes", "account", needs=("user_token",))
def account_error_codes(ctx):
    """Every account-surface route answers a bad request (unknown id, invalid body) with a
    4xx carrying a machine `code`, never a 5xx. Lists each route that breaks the contract."""
    mutating(ctx)
    z = "01GIGAGIGAGIGAGIGAGIGAGIGA"
    probes = [("DELETE", f"/v1/auth/api-keys/key_{z}", None, (404,)),
              ("POST", "/v1/auth/api-keys", {"name": 5}, (400,)),
              ("POST", "/v1/auth/orgs", {"name": "x"}, (400,)),
              ("POST", "/v1/auth/orgs/switch", {"orgId": "org_" + z}, (403,)),
              ("DELETE", f"/v1/auth/orgs/members/user_{z}", None, (404,)),
              ("PATCH", f"/v1/auth/orgs/members/user_{z}", {"role": "member"}, (404,)),
              ("PATCH", f"/v1/auth/orgs/invites/inv_{z}", {"role": "member"}, (404,)),
              ("DELETE", f"/v1/auth/orgs/invites/inv_{z}", None, (404,)),
              ("POST", f"/v1/auth/orgs/invites/inv_{z}/decline", {}, (403, 404)),
              ("POST", "/v1/auth/orgs/invites/accept", {"code": "nope"}, (400, 403, 404, 410)),
              ("POST", "/v1/auth/orgs/members/invite", {"email": "not-an-email"}, (400,)),
              ("PATCH", "/v1/auth/profile", {"image": "nope"}, (400,)),
              ("GET", f"/v1/auth/users/user_{z}/avatar", None, (404,)),
              ("GET", f"/v1/secrets/sec_{z}", None, (404,)),
              ("PATCH", f"/v1/secrets/sec_{z}", {"description": "x"}, (404,)),
              ("DELETE", f"/v1/secrets/sec_{z}", None, (404,)),
              ("POST", f"/v1/secrets/sec_{z}/versions", {"value": "giga-value-1234"}, (404,)),
              ("DELETE", f"/v1/secrets/bindings/sbd_{z}", None, (404,)),
              ("POST", "/v1/secrets", {}, (400,)),
              ("POST", "/v1/webhooks", {"url": "nope"}, (400,)),
              ("PATCH", f"/v1/webhooks/wh_{z}", {"enabled": False}, (404,)),
              ("DELETE", f"/v1/webhooks/wh_{z}", None, (404,)),
              ("GET", f"/v1/webhooks/wh_{z}/deliveries", None, (404,)),
              ("POST", f"/v1/webhooks/wh_{z}/test", {}, (404,)),
              ("POST", f"/v1/webhooks/wh_{z}/deliveries/dlv_{z}/retry", {}, (404,)),
              ("GET", "/v1/workers/giga-none-" + z.lower()[:8], None, (404,)),
              ("POST", f"/v1/workers/giga-none-{z.lower()[:8]}/activate", {"version": "0123456789abcdef"}, (404,)),
              ("PUT", "/v1/billing/limits", {"usage_limit_usd": -1}, (400,)),
              ("PUT", f"/v1/billing/user-limits/user_{z}", {"limit_usd": 1}, (400, 404)),
              ("GET", "/v1/audit?since=not-a-date", None, (200, 400)),
              ("GET", "/v1/billing/usage?since_ms=banana", None, (200, 400))]
    broken, five = [], []
    for m, p, body, ok in probes:
        code, b, _ = call(ctx, m, p, body)
        if code >= 500 or code == 0:
            five.append(f"{m} {p} -> {code}")
        elif code not in ok:
            broken.append(f"{m} {p} -> {code} (wanted {'|'.join(map(str, ok))})")
        elif code >= 400 and not has_code(b):
            broken.append(f"{m} {p} -> {code} no code")
    ctx.metric("routes_probed", len(probes))
    ctx.metric("routes_breaking_contract", len(broken) + len(five))
    if five or broken:
        raise Fail(f"{len(five)} 5xx, {len(broken)} contract breaks: " + "; ".join(five + broken)[:1300])
