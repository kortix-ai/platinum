"""Browsers: a headless Chromium in its own sandbox, driven over an authenticated CDP URL.

One check walks what a user's agent does: create (retry-safe), speak CDP through the tokened
URL, be refused without the token, time a heavy page's load and a screenshot from inside the
guest, pause (closing a CDP connection held open), fail to wake it without the token, resume (the
URL from before the pause works again), rotate the URL, delete. Where browsers are switched off and the target gives no operator credential, it
asserts the off contract instead: the routes answer 404 exactly like a route that does not exist.

A second creates a browser, kills its Chromium inside it and waits for it to come back
by itself with CDP answering. A third opens memory-heavy tabs until the guest runs short of
memory and asserts that one tab's renderer is what dies, while the browser process, the CDP proxy
and the CDP connection stay. Browsers are off by default: where the target gives an operator
credential, browsers_on() switches them on for these checks.
"""
import base64
import contextlib
import hashlib
import json
import os
import re
import shlex
import socket
import ssl
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

import gutil as g
from checks_deep_network import _expose
from core import Fail, Skip, check, clock


def _http(url, timeout=30):
    """Status of a GET on a browser's preview host (0 = no HTTP answer at all)."""
    req = urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            r.read()
            return r.status
    except urllib.error.HTTPError as e:
        with e:
            return e.code
    except Exception:  # noqa: BLE001 — a reset or timeout is an answer too
        return 0


def _resolves(url):
    try:
        socket.getaddrinfo(urllib.parse.urlparse(url).hostname, 443)
        return True
    except OSError:
        return False


def _cdp_version(cdp_url, timeout=45):
    """Open the CDP WebSocket, ask Browser.getVersion, return the product string.
    A refused upgrade raises Fail naming the status line."""
    u = urllib.parse.urlparse(cdp_url)
    secure = u.scheme == "wss"
    raw = socket.create_connection((u.hostname, u.port or (443 if secure else 80)), timeout=timeout)
    sock = ssl.create_default_context().wrap_socket(raw, server_hostname=u.hostname) if secure else raw
    try:
        sock.settimeout(timeout)
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        key = base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f"GET {path} HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, buf = buf.partition(b"\r\n\r\n")
        status = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in status + " ":
            raise Fail(f"CDP upgrade refused: {status[:80]}")

        payload = json.dumps({"id": 1, "method": "Browser.getVersion"}).encode()
        mask = os.urandom(4)
        frame = bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        sock.sendall(frame)

        def take(n):
            nonlocal buf
            while len(buf) < n:
                chunk = sock.recv(65536)
                if not chunk:
                    raise Fail("CDP socket closed before Browser.getVersion answered")
                buf += chunk
            out, buf = buf[:n], buf[n:]
            return out

        for _ in range(200):  # events may arrive before the answer
            b0, b1 = take(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", take(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", take(8))[0]
            body = take(n)
            if b0 & 0x0F != 0x1:
                continue
            msg = json.loads(body)
            if msg.get("id") == 1:
                return str((msg.get("result") or {}).get("product") or "")
        raise Fail("no answer to Browser.getVersion in 200 frames")
    finally:
        sock.close()


def refusal(err):
    """How a failed CDP upgrade ended, from what _cdp_version raised: 'refused' (a 4xx answer),
    'closed' (closed or reset before any answer), 'reached' (upgraded, then lost) or None (a
    timeout, a TLS error, a 5xx: says nothing about whether the URL is let in)."""
    if isinstance(err, (ConnectionResetError, BrokenPipeError)):
        return "closed"
    msg = str(err)
    m = re.match(r"CDP upgrade refused: HTTP/1\.[01] (\d{3})", msg)
    if m:
        return "refused" if 400 <= int(m.group(1)) < 500 else None
    if msg.strip() == "CDP upgrade refused:":
        return "closed"
    if isinstance(err, Fail) and "closed before Browser.getVersion answered" in msg:
        return "reached"
    return None


def _refused(cdp_url):
    """True only when the upgrade at this URL is answered with a 4xx or closed before any answer;
    False when it reaches the browser. Anything else (a timeout, a TLS error, a 5xx) is a Fail:
    it proves nothing about the token."""
    try:
        _cdp_version(cdp_url, timeout=20)
        return False
    except (Fail, OSError) as e:
        how = refusal(e)
        if how is None:
            raise Fail(f"no clear answer at {cdp_url[:24]}...: {type(e).__name__}: {str(e)[:120]}")
        return how != "reached"


def _without_token(cdp_url):
    return cdp_url.split("?", 1)[0]


def _want(code, b, status, what):
    if code != 200 and code != 201 or not isinstance(b, dict) or b.get("status") != status:
        raise Fail(f"{what} -> {code}: {str(b)[:200]}")
    return b


# Ceilings a regression must not cross, about twice what the lane measured for the previous image
# (create 5.5 s, first CDP answer through the URL 0.13 s, 2026-11-21) and well above the current one.
BROWSER_CREATE_MAX_MS = 12000
CDP_FIRST_ANSWER_MAX_MS = 3000


@check("browsers.lifecycle", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_lifecycle(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers?limit=1")
    if code == 404 and not _operator_key(ctx):
        # Switched off and no way to switch them on: every browsers route must look like no route at all.
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-off"})
        if code != 404 or not isinstance(b, dict) or b.get("code") != "not_found":
            raise Fail(f"browsers off, but POST /v1/browsers -> {code}: {str(b)[:160]}")
        ctx.metric("browsers_enabled", False)
        ctx.note("browsers are switched off on this target: asserted the off contract only")
        return
    with browsers_on(ctx), failure_metric(ctx):
        _lifecycle(ctx)


@contextlib.contextmanager
def failure_metric(ctx):
    """A failure's message also as the metric `failed`: a lane report carries a check's metrics, not its detail."""
    try:
        yield
    except Fail as e:
        ctx.metric("failed", str(e)[:300])
        raise


def _record_browser_log(ctx, sid):
    """The guest supervisor's last lines as the metric `browser_log`, for a failure (best effort)."""
    with contextlib.suppress(Exception):
        out = ctx.exec(sid, _BROWSER_LOG, check_rc=False, timeout_ms=15000)[0]
        ctx.metric("browser_log", out.strip().splitlines()[-6:])


# The guest supervisor's own lines (restarts and why), from both halves of the capped app log.
_BROWSER_LOG = "cat /var/log/pt-app.log.1 /var/log/pt-app.log 2>/dev/null | grep '\\[pt-browser\\]' | tail -6; true"


def _lifecycle(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers?limit=1")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/browsers -> {code}: {str(b)[:200]}")
    ctx.metric("browsers_enabled", True)

    ctx.reserve()
    key = f"giga-{ctx.run_id}-{os.urandom(4).hex()}"
    body = {"name": f"giga-{os.urandom(4).hex()}"}
    t0, sent = clock(), time.time()
    code, made, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False,
                            headers={"Idempotency-Key": key})
    answered = time.time()
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if code != 201 or not isinstance(made, dict) or not str(made.get("id", "")).startswith("brw_"):
        raise Fail(f"create -> {code}: {str(made)[:200]}")
    created_ms = (clock() - t0) * 1000
    ctx.time("browser_create", created_ms)
    bid, sid, url = made["id"], made.get("sandbox_id"), made.get("cdp_url") or ""
    if sid:
        ctx.adopt(sid)  # the safety net if this check dies before its own delete
    try:
        if made.get("status") != "running" or not url.startswith(("wss://", "ws://")):
            raise Fail(f"create returned status={made.get('status')!r} cdp_url={url[:24]!r}")
        # The create says how long it took (ready_at less created_at): never more than the call itself.
        took = made.get("started_in_ms")
        if not isinstance(took, int) or took < 0 or took > (answered - sent) * 1000 + 1000:
            raise Fail(f"create's started_in_ms={took!r}, the call took {round((answered - sent) * 1000)} ms")
        ctx.time("browser_started_in", took)
        _record_create_phases(ctx, sid, sent, answered)
        if created_ms > BROWSER_CREATE_MAX_MS:
            raise Fail(f"create took {created_ms:.0f} ms, over {BROWSER_CREATE_MAX_MS}")

        code, again, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, headers={"Idempotency-Key": key})
        if code != 200 or not isinstance(again, dict) or again.get("id") != bid:
            raise Fail(f"same Idempotency-Key -> {code} id={isinstance(again, dict) and again.get('id')}, wanted 200 {bid}")

        edge = _resolves(url)
        if edge:
            t0 = clock()
            product = _cdp_version(url)
            first_ms = (clock() - t0) * 1000
            ctx.time("cdp_first_answer", first_ms)
            if first_ms > CDP_FIRST_ANSWER_MAX_MS:
                raise Fail(f"the first CDP answer through the URL took {first_ms:.0f} ms, over {CDP_FIRST_ANSWER_MAX_MS}")
            if "Chrome" not in product:
                raise Fail(f"Browser.getVersion product = {product[:80]!r}")
            for label, u in (("no token", _without_token(url)), ("wrong token", _without_token(url) + "?t=abc.def")):
                if not _refused(u):
                    raise Fail(f"{label}: a CDP client got through")
        else:
            ctx.note("preview host does not resolve from this runner: CDP and token checks not made")
        ctx.metric("cdp_checked", edge)
        _page_speed(ctx, sid)

        # A pause closes every open CDP connection at once (docs/browsers-manage.md, Pause and resume a browser). It
        # used to leave the socket open, every command timing out, for 65-120 s. The URL stays valid.
        held = _Cdp(url) if edge else None
        try:
            if held and held.call("Browser.getVersion") is None:
                raise Fail("a CDP connection opened for the pause did not answer before it")
            code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=180)
            _want(code, b, "paused", "pause")
            if held:
                held.call("Browser.getVersion", timeout=10)
                if not held.closed:
                    raise Fail("a CDP connection open before the pause is still open after it")
        finally:
            if held:
                held.close()
        if edge:
            with contextlib.suppress(Fail):
                _refused(_without_token(url))
            code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            _want(code, b, "paused", "an unauthenticated request woke the browser: get")

        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=240)
        _want(code, b, "running", "resume")
        ctx.time("browser_resume", (clock() - t0) * 1000)
        before_pause, url = url, b.get("cdp_url") or ""
        if not url:
            raise Fail("resume returned no cdp_url")
        # The pause took nothing from the URL a client already held: it reaches the browser again.
        if edge and "Chrome" not in _cdp_version(before_pause):
            raise Fail("the CDP URL from before the pause does not reach the resumed browser")

        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True, "ttl_seconds": 300})
        fresh = isinstance(b, dict) and b.get("cdp_url") or ""
        if code != 200 or not fresh or fresh == url:
            raise Fail(f"rotate -> {code}: {str(b)[:80]}")
        if edge:
            if not _refused(url):
                raise Fail("a URL issued before the rotate still reaches the browser")
            if "Chrome" not in _cdp_version(fresh):
                raise Fail("the rotated URL does not reach the browser")
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200 or not isinstance(b, dict) or b.get("status") != "deleted":
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
    # A deleted browser stays readable by id as `deleted` and leaves the list.
    code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
    _want(code, b, "deleted", "get after delete")
    code, b, _ = ctx.req("GET", "/v1/browsers?limit=200")
    if code != 200 or any(r.get("id") == bid for r in (b.get("rows") or [])):
        raise Fail(f"a deleted browser is still listed ({code})")
    if sid:
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        if code == 200 and isinstance(s, dict) and s.get("state") not in ("deleted", "deleting", "destroyed", "destroying"):
            raise Fail(f"the browser's sandbox outlived it: state={s.get('state')!r}")


def _iso_s(v):
    """An ISO-8601 timestamp (any number of fraction digits, Z or an offset) as epoch seconds."""
    m = re.match(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$", str(v or ""))
    if not m:
        return None
    zone = m.group(3) if m.group(3) and m.group(3) != "Z" else "+00:00"
    return datetime.fromisoformat(m.group(1) + zone).timestamp() + float("0." + (m.group(2) or "0"))


def create_phases(sent, answered, row_created, guest_now, guest_uptime):
    """Where a browser create's time went, in ms: the caller's clock (sent, answered), the control
    plane's (the sandbox row's created_at) and the guest's (its clock less its uptime is when its
    kernel started). A guest that started before its own sandbox row was restored from a memory snapshot,
    not booted; only a boot has a boot phase and a startup phase."""
    boot = guest_now - guest_uptime
    warm = boot < row_created - 1.0
    out = {"warm": warm, "to_sandbox_row": (row_created - sent) * 1000,
           "sandbox_row_to_answer": (answered - row_created) * 1000}
    if not warm:
        out["sandbox_row_to_guest_boot"] = (boot - row_created) * 1000
        out["guest_boot_to_answer"] = (answered - boot) * 1000
    return out


def _read_create_phases(ctx, sid, sent, answered):
    """create_phases of a browser just created, or None (noted) when the guest clock or row is unreadable.
    The clocks are only as close as NTP keeps them."""
    out, _, _ = ctx.exec(sid, "date +%s.%N; cut -d' ' -f1 /proc/uptime", check_rc=False)
    _, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    created = _iso_s(isinstance(s, dict) and (s.get("createdAt") or s.get("created_at")))
    try:
        guest_now, uptime = (float(x) for x in out.split()[:2])
    except (ValueError, AttributeError):
        guest_now = uptime = None
    if created is None or guest_now is None:
        ctx.note(f"create phases not read (created_at={created!r}, guest clock {str(out)[:40]!r})")
        return None
    return create_phases(sent, answered, created, guest_now, uptime)


def _record_create_phases(ctx, sid, sent, answered):
    ph = _read_create_phases(ctx, sid, sent, answered)
    if ph is None:
        return
    ctx.metric("browser_create_warm", ph.pop("warm"))
    for k, v in ph.items():
        ctx.time(f"browser_create_{k}", v)


# How fast a page loads and a screenshot comes back, through the browser's CDP port the
# way a user's client goes, timed inside the guest so neither the network nor the runner counts.
# The page is served from the same node process on 127.0.0.1: about 4k DOM nodes, 60 images,
# 10 scripts and 5 stylesheets, never cached. Three loads in one 1280x720 tab; prints the medians.
_PAGE_SPEED_JS = r"""
const http = require('http');
const R = (n) => Array.from({ length: n }, (_, i) => i);
const page = '<!doctype html><title>heavy</title>' + R(5).map((i) => `<link rel=stylesheet href=/c${i}.css>`).join('')
  + R(60).map((i) => `<img width=120 height=80 src=/i${i}.svg>`).join('')
  + R(800).map((i) => `<p class=c${i % 5}>Paragraph ${i} <a href=#p${i}>link</a> <b>b</b> <i>i</i> lorem ipsum dolor sit amet.</p>`).join('')
  + '<table>' + R(100).map((r) => '<tr>' + R(10).map((c) => `<td>${r}.${c}</td>`).join('') + '</tr>').join('') + '</table>'
  + R(10).map((i) => `<script src=/j${i}.js></script>`).join('');
const body = (k, i) => k === 'c' ? R(200).map((j) => `.c${i} .x${j}{color:#${(j * 4099 + i) % 0xffffff}} p.c${i}:nth-child(${j}n){margin:${j % 7}px}`).join('\n')
  : k === 'i' ? `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#${(i * 7919) % 0xfff}"/></svg>`
  : `(()=>{let s=0;for(let k=0;k<200000;k++)s+=k%${i + 3};document.body.append('j'+s)})()`;
const type = { c: 'text/css', i: 'image/svg+xml', j: 'text/javascript' };
const srv = http.createServer((q, r) => {
  const m = q.url.match(/^\/([cij])(\d+)\./);
  r.writeHead(m || q.url === '/p' ? 200 : 404, { 'content-type': m ? type[m[1]] : 'text/html', 'cache-control': 'no-store' });
  r.end(m ? body(m[1], +m[2]) : page);
}).listen(0, '127.0.0.1', main);
function main() {
  const ws = new WebSocket('ws://127.0.0.1:3000/');
  let id = 0; const wait = new Map(); const on = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data);
    if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } else if (on.has(m.method)) on.get(m.method)(m); };
  const call = (method, params = {}, sessionId) => new Promise((ok, no) => { const i = ++id;
    wait.set(i, (m) => m.error ? no(new Error(method + ': ' + m.error.message)) : ok(m.result));
    ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  ws.onerror = () => { console.log(JSON.stringify({ error: 'no CDP connection on port 3000' })); process.exit(1); };
  ws.onopen = async () => { try {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, s);
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, s);
    const load = [], shot = [];
    for (let k = 0; k < 3; k++) {
      let t = performance.now();
      const loaded = new Promise((ok) => on.set('Page.loadEventFired', ok));
      await call('Page.navigate', { url: `http://127.0.0.1:${srv.address().port}/p` }, s);
      await loaded; load.push(performance.now() - t);
      t = performance.now();
      const { data } = await call('Page.captureScreenshot', { format: 'png' }, s);
      shot.push(performance.now() - t);
      if (!data || data.length < 1000) throw new Error('screenshot came back empty');
    }
    await call('Target.closeTarget', { targetId });
    console.log(JSON.stringify({ load_ms: med(load), screenshot_ms: med(shot), loads: load.map(Math.round), shots: shot.map(Math.round) }));
    process.exit(0);
  } catch (e) { console.log(JSON.stringify({ error: String(e.message).slice(0, 200) })); process.exit(1); } };
  setTimeout(() => { console.log(JSON.stringify({ error: 'no answer within 45 s' })); process.exit(1); }, 45000);
}
"""


def _page_speed_cmd():
    b64 = base64.b64encode(_PAGE_SPEED_JS.encode()).decode()
    return f"node -e \"eval(Buffer.from('{b64}','base64').toString())\""


def _page_speed(ctx, sid):
    """page_load_heavy_ms and screenshot_ms, measured in the guest (see _PAGE_SPEED_JS)."""
    if not sid:
        ctx.note("no sandbox id on the browser: page speed not measured")
        return
    out, rc, _ = ctx.exec(sid, _page_speed_cmd(), timeout_ms=60000, check_rc=False)
    try:
        r = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        r = {"error": f"exit {rc}, stdout {out[:120]!r}"}
    if "error" in r:
        raise Fail(f"page speed in the guest: {r['error']}")
    ctx.time("page_load_heavy_ms", r["load_ms"])
    ctx.time("screenshot_ms", r["screenshot_ms"])
    ctx.metric("page_load_heavy_runs_ms", r["loads"])
    ctx.metric("screenshot_runs_ms", r["shots"])


FLAG = "flags.browsers_enabled"
FLAG_OPEN_S = 90         # the config refresh is ~20 s on every control-plane instance
TEMPLATE_READY_S = 600   # the first build of a recipe on a fresh target takes a couple of minutes


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _set_flag(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


# The current browser template's name prefix, then the previous image's (apps/api/src/browsers/image.ts).
TEMPLATE_PREFIXES = ("browser-", "steel-browser-")


def _current_template(ctx):
    """The current browser template's name, from the operator path that also starts its build when it
    is missing; None without the operator credential."""
    key = _operator_key(ctx)
    if not key:
        return None
    code, b, _ = ctx.req("POST", "/v1/browsers/template", {}, retry_503=False, headers={"Authorization": f"Bearer {key}"})
    name = isinstance(b, dict) and b.get("name")
    if code >= 400 or not name:
        ctx.note(f"POST /v1/browsers/template -> {code}: the current template is not named, any ready one is used")
        return None
    return name


def _wait_template(ctx, deadline):
    """Until the current browser template is ready, where the operator credential names it: right
    after a deploy that changed the recipe the previous one serves creates while the current one
    builds, and a check must test the current one. Else until any browser template is ready (a
    create answers 503 browser_template_unavailable before)."""
    want = _current_template(ctx)
    seen = None
    while True:
        _, rows, _ = ctx.req("GET", "/v1/templates")
        rows = rows.get("rows", []) if isinstance(rows, dict) else rows if isinstance(rows, list) else []
        mine = [t for t in rows if isinstance(t, dict) and str(t.get("name", "")).startswith(TEMPLATE_PREFIXES)
                and (want is None or t.get("name") == want)]
        if any(t.get("state") == "ready" for t in mine):
            return
        seen = sorted({str(t.get("state")) for t in mine})
        if time.monotonic() > deadline:
            raise Fail(f"no browser template became ready within {TEMPLATE_READY_S} s (browser templates: {seen or 'none'})")
        time.sleep(10)


@contextlib.contextmanager
def browsers_on(ctx, template=True):
    """Browsers switched on for the length of a check, and back to how they were after.

    Already on: nothing is changed. Off: the target's operator credential turns the flag on
    (which also starts the browser template build), the namespace is waited for, and the flag is
    put back in a finally. No credential: Skip. Either way it returns once a browser template is
    ready (template=False: a check that starts no browser does not wait for one). A template it
    caused to be built stays. The flag is global, so a check using this is serial: an
    off-contract check must never run while it is on."""
    code, _, _ = ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)
    restore = None
    key = None
    if code == 404:
        key = _operator_key(ctx)
        if not key:
            raise Skip("browsers are switched off on this target and it gives no operator credential "
                       "(meta.admin_key_file) to switch them on for the check")
        old = _set_flag(ctx, key, True)
        restore = bool(old) if isinstance(old, bool) else False
        ctx.note(f"{FLAG} switched on for this check (was {old!r})")
    try:
        if restore is not None:
            end = time.monotonic() + FLAG_OPEN_S
            while ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)[0] == 404:
                if time.monotonic() > end:
                    raise Fail(f"{FLAG} is on but /v1/browsers still answers 404 after {FLAG_OPEN_S} s")
                time.sleep(2)
        if template:
            _wait_template(ctx, time.monotonic() + TEMPLATE_READY_S)
        yield
    finally:
        if restore is False:
            _set_flag(ctx, key, False)


# Chromium's browser process (not a renderer or helper) and the CDP proxy on :3000, found by their
# command lines (apps/api/src/browsers/image.ts). The brackets keep each pattern from matching the
# exec's own shell. The browser process is the chromium process with a command line, without
# --type=, whose parent is not chromium. A zombie (an exited child its parent has not reaped yet)
# keeps its comm but loses its cmdline, and a child Chromium has just forked carries the parent's
# command line until it execs; neither is a second browser process. Release gate e6d93b410
# (2026-11-23 11:39): browsers.survive "want one Chromium browser process in the guest, found
# ['330', '417']".
def _chromium_pid_cmd(proc="/proc"):
    return (f"for d in {proc}/[0-9]*; do [ \"$(cat $d/comm 2>/dev/null)\" = chromium ] || continue; "
            "case \"$(tr '\\0' ' ' <$d/cmdline 2>/dev/null)\" in ''|*--[t]ype=*) continue;; esac; "
            "pp=$(awk '/^PPid:/{print $2}' $d/status 2>/dev/null); "
            f"[ \"$(cat {proc}/$pp/comm 2>/dev/null)\" = chromium ] || echo ${{d#{proc}/}}; done; true")


def _proxy_pid_cmd(proc="/proc"):
    return (f"for d in {proc}/[0-9]*; do [ \"$(cat $d/comm 2>/dev/null)\" = node ] || continue; "
            f"tr '\\0' ' ' <$d/cmdline 2>/dev/null | grep -q '[c]dp-proxy.js' && echo ${{d#{proc}/}}; done; true")


_CHROMIUM_PID = _chromium_pid_cmd()
_PROXY_PID = _proxy_pid_cmd()


@check("browsers.survive", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_survive(ctx):
    """A browser comes back by itself after its Chromium is killed."""
    with browsers_on(ctx), failure_metric(ctx):
        _survive(ctx)


def _survive(ctx):
    bid, sid, _ = _create_watched(ctx)
    try:
        # The PID read and the kill race a Chromium that restarts on its own (a restored live image restarts it,
        # #4566): kill then says "No such process". Read the PID again and kill that one; anything else fails.
        # 2026-12-15: the e6f178ef5 gate failed here on "kill: No such process" (2 of 231 runs).
        for _ in range(5):
            before = _one_pid(ctx, sid, "chromium")
            out, rc, _ = ctx.exec(sid, f"kill -9 {before} 2>&1", check_rc=False)
            if rc == 0:
                break
            if "No such process" not in out:
                raise Fail(f"kill -9 {before} exit {rc}: {out[:160]!r}")
            ctx.note(f"Chromium {before} was gone at the kill (it restarted on its own); killing the new one")
        else:
            raise Fail("Chromium's PID changed under every one of 5 kill attempts")
        t0 = clock()
        seen = set()
        while True:
            code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            status = b.get("status") if isinstance(b, dict) else code
            seen.add(status)
            after, _, _ = ctx.exec(sid, _CHROMIUM_PID, check_rc=False)
            if status == "running" and len(after.split()) == 1 and after.split() != [before]:
                break
            if clock() - t0 > 90:
                raise Fail(f"the browser did not come back within 90 s after Chromium was killed (seen {sorted(map(str, seen))})")
            time.sleep(1)
        ctx.time("browser_server_back", (clock() - t0) * 1000)
        ctx.metric("unresponsive_seen", "unresponsive" in seen)

        code, c, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"ttl_seconds": 300})
        url = isinstance(c, dict) and c.get("cdp_url") or ""
        if code != 200 or not url:
            raise Fail(f"cdp-url after the restart -> {code}: {str(c)[:160]}")
        if _resolves(url) and "Chrome" not in _cdp_version(url):
            raise Fail("CDP does not answer through the URL after the restart")
    except Fail:
        _record_browser_log(ctx, sid)
        raise
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


@check("browsers.resume_twice", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_resume_twice(ctx):
    """A browser comes back from every pause, not only the first, with what it wrote kept.

    A restored browser's pause keeps only its disk (the guest is torn down with / mounted), so each
    resume is a cold boot of it. On Dev 2026-12-03 every one died on its SECOND resume, 15 of 15
    (failed-start, "guest not ready post-resume (disk-only boot)"): the host wrote the boot env into
    a disk whose journal still had to be replayed, and the kernel's replay at mount undid it. The
    first cold boot's session writes nothing after boot, as an agent that only reads a page does: the
    boot's own transaction is then still the journal's to replay, and any later write moves the
    journal's start past it and hides the bug (the same sequence with one `echo > file` passed, 2 of 2).
    So the disk write that proves a pause keeps data comes in the second session.

    Only a disk-only pause leads to that cold boot. With flags.fork_stop_keeps_memory on (default
    off), a browser's pause keeps its memory and the resume restores it (browsers.pause_keeps_tabs),
    so a first or second pause that saved memory is a Skip: that run never booted the kept disk."""
    with browsers_on(ctx), failure_metric(ctx):
        bid, sid, _ = _create_running(ctx)
        try:
            for n in (1, 2, 3):
                code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=180)
                if code != 200 or (b or {}).get("status") != "paused":
                    raise Fail(f"pause {n} -> {code}: {str(b)[:160]}")
                if n <= 2:
                    _, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
                    if (row or {}).get("memory_saved") is True:
                        raise Skip(f"pause {n} kept the browser's memory (flags.fork_stop_keeps_memory is on), so "
                                   f"resume {n} restores it instead of cold-booting the kept disk: the journal replay "
                                   "this check is for is not reached")
                t0 = clock()
                code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=180)
                ctx.time(f"browser_resume_{n}", (clock() - t0) * 1000)
                if code != 200 or (b or {}).get("status") != "running":
                    _, row, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                    raise Fail(f"resume {n} -> {code} {str((b or {}).get('code') or b)[:100]}; "
                               f"the browser reads {(row or {}).get('status')} {str((row or {}).get('last_error') or '')[:120]}")
                code, c, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"ttl_seconds": 300})
                url = isinstance(c, dict) and c.get("cdp_url") or ""
                if code != 200 or not url:
                    raise Fail(f"cdp-url after resume {n} -> {code}: {str(c)[:160]}")
                if _resolves(url) and "Chrome" not in _cdp_version(url):
                    raise Fail(f"CDP does not answer after resume {n}")
                if n == 2:
                    # Written on a cold-booted disk and NOT synced: the pause must keep it.
                    ctx.exec(sid, "echo kept > /var/tmp/giga-resume-mark")  # a failed write fails here, as itself
                if n == 3:
                    kept, _, _ = ctx.exec(sid, "cat /var/tmp/giga-resume-mark 2>&1", check_rc=False)
                    if "kept" not in kept:
                        raise Fail(f"after resume 3 the disk lost what was written before pause 3: {kept[:120]!r}")
            ctx.metric("resumes", 3)
        except Fail:
            _record_browser_log(ctx, sid)
            raise
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


# In the guest: open tabs once, stamp a JS global in each, then (with "check") report which of
# those tabs still exist and still hold their stamp. Raw DevTools on :9222, which a browser
# restored from the template image does not answer when its create does: the create hands it out
# once the CDP proxy listens ("without waiting for Chromium"), and the proxy holds its own clients
# until Chromium is up, but nothing holds a client of :9222 itself. The lane's first run opened
# tabs before Chromium listened ("TypeError: fetch failed", 2026-12-04), so both modes first wait
# for /json/version, up to TABS_DEVTOOLS_WAIT_S; a resume that cold-booted is waited for the same
# way, and then reports the tabs it lost instead of a fetch error.
TABS_DEVTOOLS_WAIT_S = 45
_TABS_JS = r"""
const [mode, want] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const devtoolsUp = async () => {
  const end = Date.now() + __WAIT_S__ * 1000;
  for (;;) {
    try { if ((await fetch('http://127.0.0.1:9222/json/version')).ok) return; } catch {}
    if (Date.now() > end) throw new Error('Chromium DevTools (127.0.0.1:9222) did not answer within __WAIT_S__ s');
    await sleep(250);
  }
};
const list = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter((t) => t.type === 'page');
const ev = (url, expression) => new Promise((res) => {
  const ws = new WebSocket(url); const done = (v) => { try { ws.close(); } catch {} res(v); };
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) done(d.result?.result?.value ?? null); };
  ws.onerror = () => done(null); setTimeout(() => done(null), 8000);
});
(async () => {
  await devtoolsUp();
  if (mode === 'open') {
    for (let i = 0; i < 3; i++) await fetch('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' });
    const tabs = await list();
    for (const t of tabs) await ev(t.webSocketDebuggerUrl, `window.__giga = ${JSON.stringify(t.id)}; 1`);
    console.log(JSON.stringify(tabs.map((t) => t.id).sort()));
  } else {
    const tabs = await list(); const kept = [];
    for (const t of tabs) if ((await ev(t.webSocketDebuggerUrl, 'window.__giga || null')) === t.id) kept.push(t.id);
    console.log(JSON.stringify(kept.sort()));
  }
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
""".replace("__WAIT_S__", str(TABS_DEVTOOLS_WAIT_S))
# The guest exec's own budget: the DevTools wait plus the tab work.
TABS_EXEC_MS = (TABS_DEVTOOLS_WAIT_S + 45) * 1000
FORK_FLAG = "flags.fork_stop_keeps_memory"


def _fork_keep_memory_of_host(ctx, key, sid):
    """(host id, forkKeepMemoryV) of the host running sid, or None when the admin reads do not say.
    An agent that honours keepForkMemory sends forkKeepMemoryV on every beat, and the control plane
    drops it when an agent rolled back past it, so 0 (absent) is an agent that predates it."""
    hdr = {"Authorization": f"Bearer {key}"}
    code, b, _ = ctx.req("GET", f"/internal/admin/sandboxes.json?q={sid}&limit=5", headers=hdr)
    rows = b.get("rows") if code == 200 and isinstance(b, dict) else None
    hid = next((r.get("hostId") for r in rows or [] if isinstance(r, dict) and r.get("id") == sid), None)
    if not hid:
        return None
    code, hosts, _ = ctx.req("GET", "/internal/admin/hosts.json", headers=hdr)
    host = next((h for h in hosts if isinstance(h, dict) and h.get("id") == hid), None) \
        if code == 200 and isinstance(hosts, list) else None
    if host is None:
        return None
    v = (host.get("metadata") or {}).get("forkKeepMemoryV")
    return hid, v if isinstance(v, int) else 0


def _memory_not_saved(ctx, key, sid, n, saved):
    """A pause that saved only the disk: Skip when the host's agent predates keepForkMemory (the
    hosts roll apart from the control plane), Fail otherwise."""
    why = f"pause {n} did not save memory (memory_saved={saved!r}): the host stopped the fork disk-only"
    host = _fork_keep_memory_of_host(ctx, key, sid)
    if host is None:
        raise Fail(why + "; the host's agent version could not be read, so it may lack keepForkMemory "
                   "(an agent older than this check ignores the hint)")
    hid, v = host
    if v < 1:
        raise Skip(f"host {hid} runs an agent without keepForkMemory (no forkKeepMemoryV in its heartbeat): "
                   "roll the hosts, then rerun")
    raise Fail(why + f" on host {hid}, whose agent honours keepForkMemory (forkKeepMemoryV={v}): "
               "the restore marker or the prefault confirmation was missing (host journal: 'warm-fork origin' / 'prefault')")


@check("browsers.pause_keeps_tabs", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_pause_keeps_tabs(ctx):
    """A paused browser comes back with Chromium and its open tabs alive (flags.fork_stop_keeps_memory).

    A browser is a warm fork (restored from the template's memory image), and a fork's stop was
    disk-only: every pause dropped Chromium and its tabs, and every resume was a ~4 s cold boot (Dev
    2026-12-03). With the flag on, the host takes a memory image once the restore's prefault is
    confirmed, and the resume restores it. The check turns the flag on for itself with the operator
    credential and puts it back; it runs three pause/resume cycles (the second and third re-snapshot
    a VM that was itself resumed from a memory image) and asserts the same tabs, each still holding
    the JS value stamped in it before the first pause, and memory_saved on every stop. It puts the
    flag back to False, its default, never to what it read: an overlapping run's True must not
    outlive both. A pause that saved only the disk on a host whose agent predates keepForkMemory
    (hosts.metadata.forkKeepMemoryV) is a Skip, not a Fail."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("needs the operator credential (meta.admin_key_file) to turn on " + FORK_FLAG)
    with browsers_on(ctx), failure_metric(ctx):
        code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FORK_FLAG}", {"value": True}, retry_503=False,
                             headers={"Authorization": f"Bearer {key}"})
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"PUT {FORK_FLAG} -> {code}: {str(b)[:160]}")
        old = b.get("old")  # what the flag was before this run (restored below)
        try:
            time.sleep(25)  # every control-plane instance reads config again within ~20 s
            bid, sid, _ = _create_running(ctx)
            try:
                put = "echo " + base64.b64encode(_TABS_JS.encode()).decode() + " | base64 -d > /tmp/giga-tabs.js"
                out, _, _ = ctx.exec(sid, f"{put} && node /tmp/giga-tabs.js open", timeout_ms=TABS_EXEC_MS)
                tabs = json.loads(out.strip().splitlines()[-1])
                if not isinstance(tabs, list) or len(tabs) < 3:
                    raise Fail(f"opening tabs in the guest: {out[-200:]!r}")
                for n in (1, 2, 3):
                    t0 = clock()
                    code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=180)
                    ctx.time(f"browser_pause_{n}", (clock() - t0) * 1000)
                    if code != 200 or (b or {}).get("status") != "paused":
                        raise Fail(f"pause {n} -> {code}: {str(b)[:160]}")
                    _, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
                    if (row or {}).get("memory_saved") is not True:
                        _memory_not_saved(ctx, key, sid, n, (row or {}).get("memory_saved"))
                    t0 = clock()
                    code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=180)
                    ctx.time(f"browser_resume_{n}", (clock() - t0) * 1000)
                    if code != 200 or (b or {}).get("status") != "running":
                        raise Fail(f"resume {n} -> {code}: {str((b or {}).get('code') or b)[:160]}")
                    out, _, _ = ctx.exec(sid, "node /tmp/giga-tabs.js check", timeout_ms=TABS_EXEC_MS, check_rc=False)
                    try:
                        kept = json.loads(out.strip().splitlines()[-1])
                    except (ValueError, IndexError):
                        raise Fail(f"after resume {n} the tab check printed {out[-200:]!r}")
                    if kept != tabs:
                        raise Fail(f"after resume {n} the tabs that kept their page state are {kept}, wanted {tabs}")
                ctx.metric("tabs_kept", len(tabs))
            except Fail:
                _record_browser_log(ctx, sid)
                raise
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        finally:
            # Put back only what this run changed: a flag that was already on (a deliberate rollout)
            # stays on; one this run turned on goes back off. An overlapping run that read our True
            # leaves it on until this run's restore, which turns it off.
            if old is not True:
                ctx.req("PUT", f"/internal/admin/config/{FORK_FLAG}", {"value": False}, retry_503=False,
                        headers={"Authorization": f"Bearer {key}"})


# A state in Playwright's storageState shape. Nothing here is fetched: loading and
# capture answer every request inside the guest, so the sites need not exist.
_PROFILE_STATE = {
    "cookies": [
        {"name": "giga_session", "value": "s-1", "domain": "profiles.giga.example", "path": "/",
         "expires": -1, "httpOnly": True, "secure": True, "sameSite": "Lax"},
        {"name": "giga_pref", "value": "dark", "domain": ".giga.example", "path": "/",
         "expires": 4102444800, "httpOnly": False, "secure": False, "sameSite": "Lax"},
    ],
    "origins": [{"origin": "https://profiles.giga.example",
                 "localStorage": [{"name": "giga_token", "value": "t-1"}, {"name": "giga_n", "value": "1"}]}],
}


@check("browsers.profiles", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_profiles(ctx):
    """A saved profile survives a full trip through a real browser: upload a state, start a
    browser from it, save that browser into a second profile, and read back the same cookies
    (httpOnly and session ones included) and localStorage. A missing profile refuses the
    create before any sandbox exists."""
    with browsers_on(ctx):
        _profiles(ctx)


def _profiles(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers/profiles?limit=1")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/browsers/profiles -> {code}: {str(b)[:200]}")

    tag = os.urandom(4).hex()
    made = []
    bid = None
    try:
        for which in ("src", "dst"):
            code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-{which}"})
            if code != 201 or not str((p or {}).get("id", "")).startswith("bpf_"):
                raise Fail(f"create profile -> {code}: {str(p)[:200]}")
            made.append(p["id"])
        src, dst = made

        code, p, _ = ctx.req("PUT", f"/v1/browsers/profiles/{src}/state", _PROFILE_STATE)
        if code != 200 or p.get("cookie_count") != 2 or p.get("origins") != ["https://profiles.giga.example"]:
            raise Fail(f"upload -> {code}: {str(p)[:200]}")
        if "s-1" in json.dumps(p) or "t-1" in json.dumps(p):
            raise Fail("a profile read carries a stored value")
        code, s, _ = ctx.req("GET", f"/v1/browsers/profiles/{src}/state")
        if code != 200 or s != _PROFILE_STATE:
            raise Fail(f"download -> {code}: the state is not what was uploaded")

        code, b, _ = ctx.req("POST", "/v1/browsers", {"profile_id": "bpf_00000000000000000000000000"}, timeout=60)
        if code != 404:
            raise Fail(f"create with a missing profile -> {code}: {str(b)[:160]}")

        ctx.reserve()
        t0 = clock()
        code, br, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-{tag}", "profile_id": src},
                              timeout=240, retry_503=False)
        if code != 201 or not isinstance(br, dict) or br.get("status") != "running":
            raise Fail(f"create from profile -> {code}: {str(br)[:200]}")
        ctx.time("browser_create_from_profile", (clock() - t0) * 1000)
        bid = br["id"]
        if br.get("sandbox_id"):
            ctx.adopt(br["sandbox_id"])

        t0 = clock()
        code, p, _ = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": dst}, timeout=120)
        if code != 200 or "https://profiles.giga.example" not in (p.get("origins") or []):
            raise Fail(f"save-profile -> {code}: {str(p)[:200]}")
        ctx.time("browser_save_profile", (clock() - t0) * 1000)
        code, got, _ = ctx.req("GET", f"/v1/browsers/profiles/{dst}/state")
        if code != 200:
            raise Fail(f"download saved -> {code}")
        for want in _PROFILE_STATE["cookies"]:
            have = [c for c in got.get("cookies", []) if c.get("name") == want["name"] and c.get("domain") == want["domain"]]
            if not have or any(have[0].get(k) != want[k] for k in ("value", "httpOnly", "secure", "sameSite")):
                raise Fail(f"cookie {want['name']} did not survive the trip: {have[:1]}")
            if (have[0].get("expires") == -1) != (want["expires"] == -1):
                raise Fail(f"cookie {want['name']} changed between session and persistent")
        ls = {o["origin"]: {i["name"]: i["value"] for i in o["localStorage"]} for o in got.get("origins", [])}
        if ls.get("https://profiles.giga.example") != {"giga_token": "t-1", "giga_n": "1"}:
            raise Fail(f"localStorage did not survive the trip: {ls.get('https://profiles.giga.example')}")
    finally:
        if bid:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        for pid in made:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
    for pid in made:
        code, _, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if code != 404:
            raise Fail(f"a deleted profile still reads ({code})")


# ── memory: a tab goes, the browser stays ───────────────────────────────────

MEM_TABS = 14          # 14 x 150 MB of random bytes: past a 2 GB guest's RAM and its zram swap
MEM_TAB_MB = 150
MEM_GAP_S = 3          # one tab every 3 s
MEM_KILL_WAIT_S = 240  # the tabs are all open after ~45 s; the guard acts after 10 s of stall
MEM_WATCH_S = 30       # once the tabs are closed after the first kill, no second kill may follow (avg10 decays in ~11 s)

# Each Chromium browser process, renderer and the CDP proxy (the server) with its oom_score_adj. A
# process whose command line reads empty is exiting (a killed tab not yet reaped) and is left out:
# it is no second browser process. The
# exec's own shell carries this text in its command line but starts with "sh", so it never
# matches the server's pattern.
_MEM_PROCS = (
    "for d in /proc/[0-9]*; do p=${d#/proc/}; c=$(cat $d/comm 2>/dev/null) || continue; "
    "a=$(cat $d/oom_score_adj 2>/dev/null); l=$(tr '\\0' ' ' <$d/cmdline 2>/dev/null); "
    "case \"$c\" in chromium|chrome) case \"$l\" in *--type=renderer*) echo \"renderer $p $a\";; "
    "*--type=*|'') ;; *) pp=$(awk '/^PPid:/{print $2}' $d/status 2>/dev/null); "
    "[ \"$(cat /proc/$pp/comm 2>/dev/null)\" = chromium ] || echo \"browser $p $a\";; esac;; esac; "
    "case \"$l\" in node\\ *cdp-proxy.js*) echo \"server $p $a\";; esac; done; true")
# The guard's lines since the start, the kernel's OOM kills, the memory pressure.
_MEM_LOOK = ("tail -n +$(( {n} + 1 )) /run/pt/events 2>/dev/null; echo ---; "
             "dmesg 2>/dev/null | grep -E 'Killed process [0-9]+' | tail -5; echo ---; "
             "cat /proc/pressure/memory 2>/dev/null; true")

_GUARD_ACT = re.compile(r"\b(slowed|paused|stopped) (\S+) \(pid (\d+)")
_KERNEL_KILL = re.compile(r"Killed process (\d+) \((\S+)\)")
_PSI_FULL = re.compile(r"^full avg10=([\d.]+)", re.M)


def _heavy_page(i):
    """A tab holding MEM_TAB_MB of random bytes (zram cannot shrink them)."""
    seed = int.from_bytes(os.urandom(4), "big") or 1
    html = (f"<title>heavy {i}</title><script>let x = {seed}; const keep = [];"
            f"for (let c = 0; c < {MEM_TAB_MB} / 16; c++) {{ const a = new Uint32Array(4 << 20);"
            "for (let i = 0; i < a.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; a[i] = x; } keep.push(a); }"
            "window.keep = keep;</script>")
    return "data:text/html," + urllib.parse.quote(html)


class _Cdp:
    """One CDP WebSocket kept open: calls by id with a deadline, events kept, a close seen.
    Frames are parsed only once whole, so a call that times out leaves the stream in sync."""

    def __init__(self, url, timeout=45):
        u = urllib.parse.urlparse(url)
        raw = socket.create_connection((u.hostname, u.port or (443 if u.scheme == "wss" else 80)), timeout=timeout)
        self.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=u.hostname) if u.scheme == "wss" else raw
        self.sock.settimeout(timeout)
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        self.buf = bytearray(rest)  # grows in place: a 30 MB answer is not copied per chunk
        status = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in status + " ":
            raise Fail(f"CDP upgrade refused: {status[:80]}")
        self.id, self.events, self.closed = 0, [], False

    def _frame(self):
        b = self.buf
        if len(b) < 2:
            return None
        n, at = b[1] & 0x7F, 2
        if n == 126:
            if len(b) < 4:
                return None
            n, at = struct.unpack(">H", b[2:4])[0], 4
        elif n == 127:
            if len(b) < 10:
                return None
            n, at = struct.unpack(">Q", b[2:10])[0], 10
        if len(b) < at + n:
            return None
        self.buf = b[at + n:]
        return b[0] & 0x0F, b[at:at + n]

    def _send(self, payload):
        mask, n = os.urandom(4), len(payload)
        head = bytes([0x81, 0x80 | n]) if n < 126 else (bytes([0x81, 0xFE]) + struct.pack(">H", n) if n < 65536
                                                         else bytes([0x81, 0xFF]) + struct.pack(">Q", n))
        self.sock.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(payload)))

    def call(self, method, params=None, timeout=20, session=None, error=False):
        """The call's result, or None when it got no answer in time (or the socket closed).
        `session` sends it to an attached target; `error` returns an error answer as
        {"error": ...} instead of None."""
        if self.closed:
            return None
        self.id += 1
        mine = self.id
        msg = {"id": mine, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        try:
            self._send(json.dumps(msg).encode())
        except OSError:
            self.closed = True
            return None
        end = time.monotonic() + timeout
        while True:
            f = self._frame()
            if f is not None:
                op, body = f
                if op == 0x8:
                    self.closed = True
                    return None
                if op != 0x1:
                    continue
                msg = json.loads(body)
                if msg.get("id") == mine:
                    return {"error": msg["error"]} if error and "error" in msg else msg.get("result")
                if msg.get("method"):
                    self.events.append(msg)
                continue
            left = end - time.monotonic()
            if left <= 0:
                return None
            self.sock.settimeout(left)
            try:
                chunk = self.sock.recv(1 << 20)
            except (socket.timeout, TimeoutError):
                return None
            except OSError:
                chunk = b""
            if not chunk:
                self.closed = True
                return None
            self.buf += chunk

    def close(self):
        with contextlib.suppress(OSError):
            self.sock.close()


def _mem_procs(out):
    """{'server': [(pid, adj)], 'browser': [...], 'renderer': [...]} from _MEM_PROCS."""
    got = {"server": [], "browser": [], "renderer": []}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[0] in got and parts[1].isdigit():
            try:
                got[parts[0]].append((int(parts[1]), int(parts[2])))
            except ValueError:
                pass
    return got


def _mem_marks_problem(procs):
    """Why the browser cannot lose a tab instead of itself (None when it can): one server and
    one browser process, and every tab's renderer marked to go first (oom_score_adj over 0,
    which Chromium sets)."""
    if len(procs["server"]) != 1 or len(procs["browser"]) != 1:
        return f"want one server and one browser process, found {procs}"
    if not procs["renderer"] or any(a <= 0 for _, a in procs["renderer"]):
        return f"a renderer is not marked to go first (oom_score_adj over 0): {procs['renderer']}"
    return None


def _mem_look(out):
    """(guard actions [(verb, comm, pid)], kernel kills [(pid, comm)], memory full avg10 or None)."""
    events, _, rest = out.partition("---\n")
    kernel, _, psi = rest.partition("---\n")
    acts = [(m.group(1), m.group(2), int(m.group(3))) for m in _GUARD_ACT.finditer(events)]
    kills = [(int(m.group(1)), m.group(2)) for m in _KERNEL_KILL.finditer(kernel)]
    m = _PSI_FULL.search(psi)
    return acts, kills, (float(m.group(1)) if m else None)


def _mem_kills(acts, kills, kernel_before=()):
    """Every pid the guard stopped or the kernel killed (not before the check), once each."""
    out = []
    for pid in [p for v, _, p in acts if v == "stopped"] + [p for p, c in kills if (p, c) not in kernel_before]:
        if pid not in out:
            out.append(pid)
    return out


def _mem_verdict(before, after, renderers, acts, kills, log, kernel_before=()):
    """None when the run shows what a user needs; else what went wrong. before/after are
    _mem_procs listings, renderers every renderer pid seen, acts/kills from _mem_look, log the
    CDP client's [(seconds, word)] with words alive, noanswer, crashed, closed."""
    keep = {before["server"][0][0]: "the server", before["browser"][0][0]: "the browser process"}
    kills = [k for k in kills if k not in kernel_before]
    for verb, comm, pid in acts:
        if pid in keep:
            return f"the guard {verb} {keep[pid]} ({comm}, pid {pid})"
    for pid, comm in kills:
        if pid in keep:
            return f"the kernel killed {keep[pid]} ({comm}, pid {pid})"
    if any(w == "closed" for _, w in log):
        return "the CDP connection closed"
    killed = _mem_kills(acts, kills)
    if not killed:
        return "nothing was killed"
    if len(killed) > 1:
        return f"{len(killed)} processes were killed ({killed}), want one: the pressure ended after the first"
    if any(pid not in renderers for pid in killed):
        return f"killed {killed}, not only renderers (renderers seen: {sorted(renderers)})"
    for role in ("server", "browser"):
        if [p for p, _ in after[role]] != [p for p, _ in before[role]]:
            return f"{keep[before[role][0][0]]} changed: {before[role]} -> {after[role]}"
    crash = next((t for t, w in log if w == "crashed"), None)
    if crash is not None and not any(w == "alive" and t > crash for t, w in log):
        return "Browser.getVersion did not answer again on the same connection after the tab died"
    return None


@check("browsers.memory_pressure", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_memory_pressure(ctx):
    """Memory-heavy tabs past what the guest holds: one tab's renderer dies, the browser
    process, the server and the CDP connection stay, and the browser answers again."""
    with browsers_on(ctx), failure_metric(ctx):
        _memory_pressure(ctx)


def _memory_pressure(ctx):
    # On the current image: its processes are what the marks below look for.
    bid, sid, url = _create_watched(ctx)
    cdp = None
    try:
        if not url.startswith(("wss://", "ws://")):
            raise Fail(f"create returned cdp_url={url[:24]!r}")
        # The tabs are driven from here, never from a process in the guest, which the guard
        # could pick under the very pressure the check makes.
        if not _resolves(url):
            raise Skip("the browser's preview host does not resolve from this runner")
        t0 = clock()
        while True:
            before = _mem_procs(ctx.exec(sid, _MEM_PROCS)[0])
            problem = _mem_marks_problem(before)
            if problem is None:
                break
            if clock() - t0 > 20:
                raise Fail(f"the browser cannot lose a tab instead of itself: {problem}")
            time.sleep(2)
        n = int(ctx.exec(sid, "wc -l < /run/pt/events 2>/dev/null || echo 0")[0].strip() or "0")
        _, kernel_before, _ = _mem_look(ctx.exec(sid, _MEM_LOOK.format(n=n))[0])
        renderers = {p for p, _ in before["renderer"]}
        cdp = _Cdp(url)
        cdp.call("Target.setDiscoverTargets", {"discover": True})
        log, acts, kills, psi, tabs, targets = [], [], [], None, 0, []
        t0 = next_tab = clock()
        killed_at = watch_from = None
        while True:
            now = clock()
            if killed_at is None and tabs < MEM_TABS and now >= next_tab:
                r = cdp.call("Target.createTarget", {"url": _heavy_page(tabs)})
                if r and r.get("targetId"):
                    targets.append(r["targetId"])
                tabs += 1
                next_tab = now + MEM_GAP_S
            log.append((clock() - t0, "alive" if cdp.call("Browser.getVersion", timeout=5) else "noanswer"))
            log += [(clock() - t0, "crashed") for e in cdp.events if e.get("method") == "Target.targetCrashed"]
            cdp.events.clear()
            if cdp.closed:
                log.append((clock() - t0, "closed"))
                break
            out, _, _ = ctx.exec(sid, _MEM_LOOK.format(n=n) + "; echo ---; " + _MEM_PROCS, check_rc=False)
            look, _, procs = out.rpartition("---\n")
            acts, kills, psi = _mem_look(look)
            renderers |= {p for p, _ in _mem_procs(procs)["renderer"]}
            if killed_at is None and _mem_kills(acts, kills, kernel_before):
                killed_at = clock()
                ctx.time("memory_victim_after", (killed_at - t0) * 1000)
                # The pressure ends here: every tab this check opened closes (the dead one too).
                # Any kill after this is one too many.
                for tid in targets:
                    cdp.call("Target.closeTarget", {"targetId": tid}, timeout=10)
                watch_from = clock()  # the watch starts once the closing is done
            if killed_at is not None and clock() - watch_from > MEM_WATCH_S:
                break
            if killed_at is None and clock() - t0 > MEM_KILL_WAIT_S:
                silent = sum(1 for _, w in log if w == "noanswer")
                raise Fail(f"nothing was killed within {MEM_KILL_WAIT_S} s of opening {tabs} heavy tabs "
                           f"({silent} pings unanswered; memory full avg10 {psi}; guard: {acts[-3:]})")
            time.sleep(1)
        after = _mem_procs(ctx.exec(sid, _MEM_PROCS)[0])
        ctx.metric("tabs_opened", tabs)
        ctx.metric("pings_unanswered", sum(1 for _, w in log if w == "noanswer"))
        ctx.metric("killed_by", "guard" if any(v == "stopped" for v, _, _ in acts) else "kernel")
        ctx.metric("memory_full_avg10", psi)
        ctx.metric("kills", len(_mem_kills(acts, kills, kernel_before)))
        ctx.metric("guard_acts", [f"{v} {c} {p}" for v, c, p in acts][-5:])
        verdict = _mem_verdict(before, after, renderers, acts, kills, log, kernel_before=kernel_before)
        if verdict:
            raise Fail(verdict)
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"after the tab died the browser reads {code} {str(b)[:160]}, want running "
                       f"(memory full avg10 {psi} at the last look; guard: {acts[-3:]})")
    except Fail:
        _record_browser_log(ctx, sid)
        raise
    finally:
        if cdp:
            cdp.close()
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


# ── a browser that stops answering comes back ───────────────────────────────

STUCK_BACK_S = 150   # the guest's watch restarts after ~30 s without an answer; Chromium starts in ~1 s

# The pid of the relay (the CDP proxy on :3000) or of Chromium's browser process.
_PIDS = {"relay": _PROXY_PID, "chromium": _CHROMIUM_PID}


# The current image's supervisor, as the template wrote it into the guest's entrypoint
# (apps/api/src/browsers/image.ts): its CDP proxy is the mark.
_CURRENT_IMAGE = "grep -c cdp-proxy.js /sbin/pt-app 2>/dev/null; true"


def _template_states(ctx):
    """{name: state} of every browser template, of this image and the previous one."""
    _, rows, _ = ctx.req("GET", "/v1/templates")
    rows = rows.get("rows", []) if isinstance(rows, dict) else rows if isinstance(rows, list) else []
    return {t.get("name"): t.get("state") for t in rows
            if isinstance(t, dict) and str(t.get("name", "")).startswith(TEMPLATE_PREFIXES)}


def _create_watched(ctx):
    """A running browser on the current image, with no template build running beside it.

    Right after a deploy that changed the recipe, the first create starts the current template's
    build (in the background, a moment after it answers) and is served from the previous template;
    the build also loads the host for minutes. Such a browser is deleted, and the check waits for
    the build to end (or, when its row is not there yet, for a browser template to become ready
    that was not before) and creates again. The browser must run the current image."""
    ready_before = {n for n, st in _template_states(ctx).items() if st == "ready"}
    bid, sid, url = _create_running(ctx)
    for _ in range(2):
        states = _template_states(ctx)
        current = ctx.exec(sid, _CURRENT_IMAGE)[0].strip() not in ("", "0")
        if current and "building" not in states.values():
            return bid, sid, url
        ctx.note(f"the browser came from {'the current' if current else 'the previous'} image while browser "
                 f"templates were {states}; waiting for the current one before testing")
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        end = time.monotonic() + TEMPLATE_READY_S
        while True:
            states = _template_states(ctx)
            fresh = {n for n, st in states.items() if st == "ready"} - ready_before
            if "building" not in states.values() and (current or fresh):
                break
            if time.monotonic() > end:
                raise Fail(f"no current browser template was ready within {TEMPLATE_READY_S} s (browser templates: {states})")
            time.sleep(10)
        bid, sid, url = _create_running(ctx)
    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    raise Fail(f"the browser runs the previous image, on the newest template too (browser templates: {_template_states(ctx)})")


def _create_running(ctx, extra=None):
    """A new browser, its sandbox adopted at once (so it is deleted whatever happens): (id, sandbox id, cdp url).
    `extra` adds create options."""
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-{os.urandom(4).hex()}", **(extra or {})},
                            timeout=240, retry_503=False)
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:120]}")
    return made["id"], sid, made.get("cdp_url") or ""


def _template_shape(ctx, template):
    """The target's shape, raised to the template's own minimum where the catalogue lists one: its defaults (a
    create below them is 400; pt-celld, Dev's net template, is 2 vCPU and 4 GiB)."""
    cpu, ram, disk = ctx.t.shape
    code, b, _ = ctx.req("GET", "/v1/templates", timeout=30)
    rows = (b if isinstance(b, list) else (b or {}).get("templates") or []) if code == 200 else []
    t = next((r for r in rows if isinstance(r, dict) and r.get("name") == template), {})
    return max(cpu, t.get("defaultCpu") or 0), max(ram, t.get("defaultRamMb") or 0), max(disk, t.get("defaultDiskGb") or 0)


def _public_site(ctx, sid, port, server, args=(), wait_s=30):
    """(origin, helper): the https origin (no trailing slash) of a site the check serves on `port` from a
    helper sandbox of its own, and that helper's id. The browser in sandbox `sid` reaches it the way any site
    on the web is reached: the helper's public preview URL, through the edge. The site never runs in the
    browser's own guest: the sandbox API refuses every key's expose of a browser's sandbox (403
    browser_sandbox_expose_refused, #4268), and a restricted browser's Chromium may not open a connection to
    its guest's own loopback or addresses (restrictedNetScript in apps/api/src/browsers/image.ts), so a
    check's site is never a name mapped to 127.0.0.1 either.

    `server` is a python3 script, run as `python3 site.py <port> <args...>`, that listens on every interface.
    The helper is made the way browsers.proxy makes its upstream's (ctx.create on meta.net_template, at that
    template's minimum shape): tagged metadata.giga_run, so the sweep finds it, and deleted by the runner
    whatever happens; the caller deletes it sooner, in its own finally. Returns once a request from the
    browser's guest through that URL gets the site's 200."""
    template = ctx.t.meta.get("net_template") or ctx.t.template
    helper, _ = ctx.create(template=template, shape=_template_shape(ctx, template))
    src = base64.b64encode(server.encode()).decode()
    argv = " ".join(shlex.quote(str(a)) for a in (port, *args))
    listening = (f"python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(1); "
                 f"sys.exit(s.connect_ex((\"127.0.0.1\",{port})))'")
    # setsid: the server outlives the exec session that starts it. Then wait until it listens, so the
    # expose below never fronts a port with nothing behind it.
    out, _, _ = ctx.exec(helper, f"echo {src} | base64 -d > /tmp/giga-site.py"
                                 f" && (setsid python3 /tmp/giga-site.py {argv} </dev/null >/tmp/giga-site.out 2>&1 &)"
                                 f" && {g.sh_wait_port(port)}; {listening} && echo up || (echo down; tail -c 400 /tmp/giga-site.out)",
                         timeout_ms=30000, check_rc=False)
    if "up" not in str(out).split():
        raise Fail(f"the helper's site is not listening on {port}: {str(out)[:300]}")
    url = _expose(ctx, helper, port, public=True)["url"].split("?", 1)[0].rstrip("/")
    out, _, _ = ctx.exec(sid, f"end=$(($(date +%s) + {wait_s})); while :; do"
                              f" c=$(curl -s -o /dev/null -m 5 -w '%{{http_code}}' '{url}/');"
                              " [ \"$c\" = 200 ] || [ $(date +%s) -ge $end ] && break; sleep 0.5; done; echo \"$c\"",
                         timeout_ms=(wait_s + 15) * 1000, check_rc=False)
    if out.split()[-1:] != ["200"]:
        guest = out.strip()[-80:]
        # A target whose network gives a guest no route back to its own public address (no hairpin: the PR
        # lane and the preprod gate's load lane, 2026-12-06) says so (core.Target.preview_route): there a
        # browser cannot reach a preview on the target. Anywhere else it is a failure. The runner's own GET
        # of the same URL goes in either message: what the preview answered from outside.
        _, runner = _runner_gets_200(f"{url}/")
        if not ctx.t.preview_route():
            raise Skip(f"{ctx.t.name} declares no route from a guest to its own public preview ({url}: guest {guest!r}, runner {runner})")
        raise Fail(f"the helper's site on {port}, asked from the browser's guest, did not answer 200 through its public preview "
                   f"{url} in {wait_s} s: {guest!r}; the runner's GET: {runner}")
    return url, helper


def _runner_gets_200(url, timeout=5, wait_s=20):
    """(ok, detail): whether the giga runner's own GET of url answers 200 within wait_s (tried again
    every second), and what the last try got: a status, or the error. A User-Agent, since the edge
    refuses Python's default."""
    end = time.monotonic() + wait_s
    while True:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                detail = f"HTTP {r.status}"
                if r.status == 200:
                    return True, detail
        except urllib.error.HTTPError as e:
            detail = f"HTTP {e.code}"
        except (urllib.error.URLError, OSError, ValueError) as e:
            detail = f"{type(e).__name__}: {str(getattr(e, 'reason', e))[:120]}"
        if time.monotonic() >= end:
            return False, detail
        time.sleep(1)


def _one_pid(ctx, sid, which, wait_s=30):
    """The one process of that kind; a server that just restarted gets wait_s to settle on one."""
    end = clock() + wait_s
    while True:
        pids = ctx.exec(sid, _PIDS[which], check_rc=False)[0].split()
        if len(pids) == 1:
            return pids[0]
        if clock() > end:
            raise Fail(f"want one {which} process in the guest, found {pids}")
        time.sleep(2)


# What the guest shows about the watch, for a failure: its restart lines, the server and browser
# process states (T = stopped), and how many supervisor shells run.
_STUCK_LOOK = ("echo watch=$(cat /var/log/pt-app.log.1 /var/log/pt-app.log 2>/dev/null | grep -c 'restarting the browser'); "
               "echo exits=$(cat /var/log/pt-app.log.1 /var/log/pt-app.log 2>/dev/null | grep -c -E 'Chromium exited|CDP proxy exited'); "
               "for d in /proc/[0-9]*; do l=$(tr '\\0' ' ' <$d/cmdline 2>/dev/null); c=$(cat $d/comm 2>/dev/null); "
               "case \"$c:$l\" in node:*cdp-proxy.js*) echo relay=${d#/proc/}:$(awk '{print $3}' $d/stat);; "
               "chromium:*--type=*) ;; chromium:*) echo chromium=${d#/proc/}:$(awk '{print $3}' $d/stat);; "
               "sh:*restarting*) echo sh=${d#/proc/};; esac; done; true")


def _stuck_look(ctx, sid):
    """A compact "watch=N exits=N relay=pid:S chromium=pid:S sh=K" (no spaces in values)."""
    out = ctx.exec(sid, _STUCK_LOOK, check_rc=False, timeout_ms=20000)[0].split()
    sh = sum(1 for w in out if w.startswith("sh="))
    return ",".join([w for w in out if not w.startswith("sh=")] + [f"sh={sh}"])


def _wait_back(ctx, bid, sid, which, old_pid, bound_s):
    """Until the browser reads `running` again on a new server: (seconds, statuses seen)."""
    t0, seen = clock(), []
    while True:
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        status = b.get("status") if isinstance(b, dict) else code
        if not seen or seen[-1] != status:
            seen.append(status)
        if isinstance(b, dict) and b.get("id") not in (None, bid):
            raise Fail(f"GET /v1/browsers/{bid} answered for {b.get('id')}")
        if status == "running":
            now = ctx.exec(sid, _PIDS[which], check_rc=False)[0].split()
            if now and old_pid not in now:
                return clock() - t0, seen
        if clock() - t0 > bound_s:
            raise Fail(f"the browser did not come back within {bound_s} s after its {which} stopped "
                       f"answering (statuses {seen}; guest {_stuck_look(ctx, sid)})")
        time.sleep(2)


@check("browsers.recovers_when_stuck", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_recovers_when_stuck(ctx):
    """A browser whose relay, then whose Chromium, is alive but stopped (SIGSTOP) is restarted
    inside the guest with nobody calling the API: it reads `running` again with the same id
    and answers CDP through its URL."""
    with browsers_on(ctx):
        _recovers_when_stuck(ctx)


def _recovers_when_stuck(ctx):
    step = "create"
    bid, sid, _ = _create_watched(ctx)
    try:
        for which in ("relay", "chromium"):
            step = f"{which}_find"
            pid = _one_pid(ctx, sid, which)
            ctx.exec(sid, f"kill -STOP {pid}")
            step = f"{which}_back"
            took, seen = _wait_back(ctx, bid, sid, which, pid, STUCK_BACK_S)
            step = f"{which}_cdp"
            ctx.time(f"back_after_{which}_stopped", took * 1000)
            ctx.metric(f"unresponsive_seen_{which}", "unresponsive" in seen)
            code, c, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"ttl_seconds": 300})
            url = isinstance(c, dict) and c.get("cdp_url") or ""
            if code != 200 or not url:
                raise Fail(f"cdp-url after the {which} restart -> {code}: {str(c)[:160]}")
            if _resolves(url) and "Chrome" not in _cdp_version(url):
                raise Fail(f"CDP does not answer through the URL after the {which} restart")
        step = None
    except Fail as e:
        # The lane publishes metrics, not the failure text: the step and what the guest showed.
        ctx.metric("failed", step)
        ctx.metric("failed_detail", re.sub(r"\s+", "_", str(e))[:240])
        if step and step != "create":
            with contextlib.suppress(Fail, OSError):
                ctx.metric("failed_guest", _stuck_look(ctx, sid))
        raise
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


# ── a very large full-page capture answers or fails, never hangs ────────────

# The capture a prod benchmark made (2026-11-21): a page 31203 px tall, full page at
# deviceScaleFactor 2, so 2560 x 62406 device pixels (about 640 MB as a bitmap, in a 2 GB box).
SHOT_W, SHOT_H, SHOT_DPR = 1280, 31203, 2
SHOT_ROW_PX = 300
SHOT_ANSWER_S = 90   # a hang held the call 65 s and more; an answer, an error or a close must come first
SHOT_BACK_S = 150    # then a fresh CDP client gets through (after a restart if it took one)


def _tall_page(height=SHOT_H, row=SHOT_ROW_PX):
    """HTML exactly `height` px tall: coloured rows of text, every row different."""
    n = height // row
    rows = "".join(f"<div style='height:{row}px;background:hsl({i * 37 % 360},70%,{40 + i * 13 % 40}%)'>row {i} "
                   + " ".join(f"w{i * 7 + j}" for j in range(60)) + "</div>" for i in range(n))
    return (f"<style>body{{margin:0}}div{{font:28px sans-serif;overflow:hidden}}</style>{rows}"
            f"<div style='height:{height - n * row}px'></div>")


def _shot_outcome(r, closed):
    """'png' (an image came back), 'error' (Chromium refused), 'closed' (the socket closed) or 'hang'."""
    if isinstance(r, dict) and r.get("data"):
        return "png"
    if isinstance(r, dict) and "error" in r:
        return "error"
    return "closed" if closed else "hang"


@check("browsers.large_screenshot", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_large_screenshot(ctx):
    """A full-page capture of a 31203 px page at deviceScaleFactor 2 answers (an image or an
    error) or its socket closes within SHOT_ANSWER_S, never hangs; after it a fresh CDP client
    gets through and the browser reads `running` with the same id."""
    with browsers_on(ctx):
        _large_screenshot(ctx)


def _large_screenshot(ctx):
    bid, sid, url = _create_watched(ctx)
    cdp = None
    try:
        if not url.startswith(("wss://", "ws://")):
            raise Fail(f"create returned cdp_url={url[:24]!r}")
        if not _resolves(url):
            raise Skip("the browser's preview host does not resolve from this runner")
        n = int(ctx.exec(sid, "wc -l < /run/pt/events 2>/dev/null || echo 0")[0].strip() or "0")
        server = _one_pid(ctx, sid, "relay")
        cdp = _Cdp(url)
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        cdp.call("Emulation.setDeviceMetricsOverride", {"width": SHOT_W, "height": 720, "deviceScaleFactor": SHOT_DPR,
                                                        "mobile": False}, session=ses)
        frame = ((cdp.call("Page.getFrameTree", session=ses) or {}).get("frameTree") or {}).get("frame", {}).get("id")
        cdp.call("Page.setDocumentContent", {"frameId": frame, "html": _tall_page()}, session=ses, timeout=60)
        h = (cdp.call("Runtime.evaluate", {"expression": "document.documentElement.scrollHeight", "returnByValue": True},
                      session=ses) or {}).get("result", {}).get("value")
        if h != SHOT_H:
            raise Fail(f"the page is {h} px tall, want {SHOT_H}")
        t0 = clock()
        r = cdp.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": True,
                                                "clip": {"x": 0, "y": 0, "width": SHOT_W, "height": SHOT_H, "scale": 1}},
                     session=ses, timeout=SHOT_ANSWER_S, error=True)
        took = clock() - t0
        outcome = _shot_outcome(r, cdp.closed)
        ctx.time("large_screenshot_answer", took * 1000)
        ctx.metric("large_screenshot_outcome", outcome)
        if outcome == "png":
            ctx.metric("large_screenshot_base64_mb", round(len(r["data"]) / 2**20, 1))
        elif outcome == "error":
            ctx.note(f"the capture was refused: {str(r['error'])[:160]}")
        cdp.close()
        cdp = None
        # What the guard did meanwhile, if anything: names which process the box gave up.
        events = ctx.exec(sid, f"tail -n +$(( {n} + 1 )) /run/pt/events 2>/dev/null; true", check_rc=False)[0]
        for line in events.splitlines()[-4:]:
            ctx.note(f"guard: {line[:240]}")
        if outcome == "hang":
            raise Fail(f"Page.captureScreenshot got no answer within {SHOT_ANSWER_S} s and the socket stayed open")
        t1 = clock()
        while True:
            code, c, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"ttl_seconds": 300}, retry_503=False)
            fresh = isinstance(c, dict) and c.get("cdp_url") or ""
            if code == 200 and fresh:
                with contextlib.suppress(Fail, OSError):
                    if "Chrome" in _cdp_version(fresh, timeout=10):
                        break
            if clock() - t1 > SHOT_BACK_S:
                raise Fail(f"after the capture ({outcome} in {took:.0f} s) no CDP client got through within {SHOT_BACK_S} s")
            time.sleep(2)
        ctx.time("large_screenshot_usable_after", (clock() - t1) * 1000)
        ctx.metric("large_screenshot_restarted", server not in ctx.exec(sid, _PIDS["relay"], check_rc=False)[0].split())
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or not isinstance(b, dict) or b.get("status") != "running" or b.get("id") != bid:
            raise Fail(f"after the capture the browser reads {code} {str(b)[:160]}, want running")
    finally:
        if cdp:
            cdp.close()
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


# ── files: a page's downloads, and files put in for a page to upload ─────────

FILES_PORT = 18126
FILES_BYTES = 300_000
UPLOAD_DIR = "/var/lib/pt-browser-files/uploads"

# The form page's read(): the chosen file's name, size and bytes (base64), for the check to hash. Not
# crypto.subtle: a page that is not a secure context (a site over plain http) has no crypto.subtle
# (a digest there threw, the promise never settled, and Runtime.evaluate's awaitPromise never answered).
# Whatever goes wrong answers {"error": ...}: a pending promise would only read as a timeout.
_FILES_FORM_READ = (
    'window.read = () => new Promise((res) => { const f = document.getElementById("f").files[0]; if (!f) return res(null);'
    ' f.arrayBuffer().then((b) => { const u = new Uint8Array(b); let s = "";'
    ' for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));'
    ' res(JSON.stringify({ name: f.name, size: f.size, base64: btoa(s) })); })'
    '.catch((e) => res(JSON.stringify({ error: String(e) }))); });'
)
_FILES_FORM_PAGE = f"<input type=file id=f><script>{_FILES_FORM_READ}</script>"

# Runs in the site's helper sandbox (_public_site), detached: `python3 site.py <port> <seed> <name>`, a site
# with a download (deterministic bytes from a seed, as _files_bytes makes them) and a form with a file input
# whose page reads the chosen file (_FILES_FORM_READ).
_FILES_SERVER = r"""
import http.server, sys
port, seed, name = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
body = bytes((i * 31 + seed) & 255 for i in range(%d))
form = %s.encode()


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_GET(self):
        if self.path == '/file':
            return self.answer(body, 'application/octet-stream', 'attachment; filename="' + name + '"')
        if self.path == '/again':
            return self.answer(b'again', 'text/plain', 'attachment; filename="again.crdownload"')
        if self.path == '/form':
            return self.answer(form, 'text/html')
        self.answer(b'<a id=d href=/file>get</a><a id=a href=/again>again</a>', 'text/html')

    def answer(self, data, ctype, disposition=None):
        self.send_response(200)
        self.send_header('content-type', ctype)
        if disposition:
            self.send_header('content-disposition', disposition)
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(('0.0.0.0', port), H).serve_forever()
""" % (FILES_BYTES, repr(_FILES_FORM_PAGE))


def _files_page_read(value):
    """What the form page's read() answered (a Runtime.evaluate value), as {name, size, sha256}; or
    the page's own answer (None, {"error": ...}) when it read no file."""
    seen = json.loads(value or "null")
    if not isinstance(seen, dict) or not isinstance(seen.get("base64"), str):
        return seen
    return {"name": seen.get("name"), "size": seen.get("size"), "sha256": hashlib.sha256(base64.b64decode(seen["base64"])).hexdigest()}


def _files_bytes(seed):
    return bytes((i * 31 + seed) & 255 for i in range(FILES_BYTES))


def _files_restricted(ctx):
    """A restricted browser, its sandbox adopted at once. A 503 while the current template builds
    is waited out (restricted CDP needs the current image)."""
    end = time.monotonic() + TEMPLATE_READY_S
    while True:
        try:
            return _create_running(ctx, {"cdp_access": "restricted"})
        except Skip:
            if time.monotonic() > end:
                raise
            time.sleep(15)


@check("browsers.files", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_files(ctx):
    """A browser's files, as an agent with only a restricted CDP URL and its owner with the API see them:
    a page's download (the agent sets nothing up) is listed with its sha256 and read back byte for byte,
    and is still there after a pause and a resume; a file the owner uploads is set on a page's file
    input over that CDP URL and the page reads the same bytes, while any other path in a file input
    is refused; a client that set a download behavior and left sends no later download outside the
    API's folder; names that try to leave the directory are refused; both files can be deleted."""
    with browsers_on(ctx), failure_metric(ctx):
        _files(ctx)


def _files(ctx):
    bid, sid, cdp_url = _files_restricted(ctx)
    c = helper = None
    try:
        tag, seed = os.urandom(4).hex(), int.from_bytes(os.urandom(1), "big")
        name, want = f"giga-{tag} report.bin", _files_bytes(seed)
        # The site runs in a helper sandbox and is reached on its public preview URL: a browser's own
        # sandbox has no expose, and a restricted browser's Chromium cannot reach its guest's own loopback.
        site, helper = _public_site(ctx, sid, FILES_PORT, _FILES_SERVER, (seed, name))

        # The agent: a page on the site, a click on its download link. It sets no download behavior.
        c = _Cdp(cdp_url)
        target = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        s = (c.call("Target.attachToTarget", {"targetId": target.get("targetId"), "flatten": True}) or {}).get("sessionId")
        if not s:
            raise Fail("no page session through the restricted CDP URL")
        c.call("Runtime.enable", session=s)
        c.call("Page.navigate", {"url": f"{site}/"}, session=s)
        time.sleep(1.5)
        t0 = clock()
        c.call("Runtime.evaluate", {"expression": "document.getElementById('d').click()"}, session=s)
        listed = None
        while clock() - t0 < 30:
            code, l, _ = ctx.req("GET", f"/v1/browsers/{bid}/downloads")
            if code != 200 or not isinstance(l, dict):
                raise Fail(f"GET downloads -> {code}: {str(l)[:200]}")
            listed = next((f for f in l.get("downloads", []) if f.get("name") == name), None)
            if listed:
                break
            time.sleep(0.5)
        if not listed:
            raise Fail(f"the page's download was not listed within 30 s: {[f.get('name') for f in l.get('downloads', [])]}")
        ctx.time("download_listed_after_click", (clock() - t0) * 1000)
        sha = hashlib.sha256(want).hexdigest()
        if (listed.get("size"), listed.get("sha256"), listed.get("mime")) != (FILES_BYTES, sha, "application/octet-stream"):
            raise Fail(f"the listing says {listed}, want size {FILES_BYTES}, sha256 {sha[:12]}…, application/octet-stream")
        path = f"/v1/browsers/{bid}/downloads/{urllib.parse.quote(name, safe='')}"
        code, got, ms = ctx.req("GET", path, raw=True, timeout=120)
        ctx.time("download_read", ms)
        if code != 200 or got != want:
            raise Fail(f"GET {path} -> {code}, {len(got) if isinstance(got, bytes) else got!r} bytes, not the {FILES_BYTES} the site sent")

        # The owner puts a file in; the agent sets it on the page's file input; the page reads it.
        up_bytes = (f"giga {tag} upload\n" * 4000).encode()
        code, up, ms = ctx.req("POST", f"/v1/browsers/{bid}/uploads?name=giga-{tag}.txt", data=up_bytes,
                               headers={"Content-Type": "application/octet-stream"}, timeout=120)
        ctx.time("upload", ms)
        if code != 201 or not isinstance(up, dict) or up.get("path") != f"{UPLOAD_DIR}/giga-{tag}.txt" \
                or up.get("sha256") != hashlib.sha256(up_bytes).hexdigest():
            raise Fail(f"POST uploads -> {code}: {str(up)[:200]}")
        c.call("Page.navigate", {"url": f"{site}/form"}, session=s)
        time.sleep(1.5)
        root = ((c.call("DOM.getDocument", {"depth": 0}, session=s) or {}).get("root") or {}).get("nodeId")
        node = (c.call("DOM.querySelector", {"nodeId": root, "selector": "#f"}, session=s) or {}).get("nodeId")
        if not node:
            raise Fail("no file input on the form page")
        tried = {p: c.call("DOM.setFileInputFiles", {"nodeId": node, "files": [p]}, session=s, error=True)
                 for p in ("/var/lib/platinum-browser/profile/Default/Cookies", f"/var/lib/platinum-browser/downloads/{name}",
                           f"{UPLOAD_DIR}/../../platinum-browser/profile/Default/Cookies")}
        let_in = [p for p, a in tried.items() if not (isinstance(a, dict) and 'cdp_access "restricted"' in str((a.get("error") or {}).get("message", "")))]
        ctx.metric("file_input_other_paths_refused", f"{len(tried) - len(let_in)}/{len(tried)}")
        if let_in:
            raise Fail(f"a restricted client set a file input to {let_in}")
        set_up = c.call("DOM.setFileInputFiles", {"nodeId": node, "files": [up["path"]]}, session=s, error=True)
        if set_up != {}:
            raise Fail(f"DOM.setFileInputFiles with the uploaded file's path -> {set_up}")
        read = c.call("Runtime.evaluate", {"expression": "window.read()", "awaitPromise": True, "returnByValue": True}, session=s) or {}
        seen = _files_page_read((read.get("result") or {}).get("value"))
        if seen != {"name": f"giga-{tag}.txt", "size": len(up_bytes), "sha256": hashlib.sha256(up_bytes).hexdigest()}:
            raise Fail(f"the page read {str(seen)[:200]} from its file input")
        ctx.metric("page_read_upload", True)
        c.close()
        c = None

        # A client that sets a download behavior and leaves (Playwright's connectOverCDP does): Chromium puts
        # the default context back to its own behavior, and a later download must still be the API's, under a
        # name it lists (the site asks for one ending in .crdownload), with nothing in Chromium's own folder.
        other = _Cdp(cdp_url)
        other.call("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": "/tmp/giga-pw", "eventsEnabled": True})
        other.close()
        time.sleep(3)
        c = _Cdp(cdp_url)
        target = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        s = (c.call("Target.attachToTarget", {"targetId": target.get("targetId"), "flatten": True}) or {}).get("sessionId")
        c.call("Runtime.enable", session=s)
        c.call("Page.navigate", {"url": f"{site}/"}, session=s)
        time.sleep(1.5)
        c.call("Runtime.evaluate", {"expression": "document.getElementById('a').click()"}, session=s)
        t0, names = clock(), []
        while clock() - t0 < 30 and "again.download" not in names:
            time.sleep(0.5)
            names = [f.get("name") for f in (ctx.req("GET", f"/v1/browsers/{bid}/downloads")[1] or {}).get("downloads", [])]
        if "again.download" not in names:
            raise Fail(f"after a client set a download behavior and left, a page's download was not listed as again.download: {names}")
        out, _, _ = ctx.exec(sid, "ls -A /var/lib/platinum-browser/Downloads 2>/dev/null | wc -l", check_rc=False)
        if out.strip() not in ("", "0"):
            raise Fail(f"{out.strip()} file(s) in Chromium's own download folder, which the API neither lists nor deletes")
        ctx.metric("kept_after_client_reset", True)
        c.close()
        c = None
        ctx.req("DELETE", f"/v1/browsers/{bid}/downloads/again.download")

        # Names that try to leave the directory.
        bad = {f"/v1/browsers/{bid}/downloads/..%2F..%2Fetc%2Fpasswd": "GET", f"/v1/browsers/{bid}/downloads/.bashrc": "GET",
               f"/v1/browsers/{bid}/uploads?name=..%2Fprofile%2Fx": "POST"}
        answers = {p: ctx.req(m, p, data=b"x" if m == "POST" else None, headers={"Content-Type": "application/octet-stream"})[0] for p, m in bad.items()}
        if any(v != 400 for v in answers.values()):
            raise Fail(f"a name that leaves the directory was not refused with 400: {answers}")

        # A pause keeps them: refused while paused, there again after the resume.
        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=120)
        _want(code, b, "paused", "pause")
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}/downloads")
        if code != 409 or (b or {}).get("code") != "browser_not_running":
            raise Fail(f"GET downloads of a paused browser -> {code}: {str(b)[:160]}")
        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=240)
        _want(code, b, "running", "resume")
        code, got, _ = ctx.req("GET", path, raw=True, timeout=120)
        if code != 200 or got != want:
            raise Fail(f"after a pause and a resume GET {path} -> {code}, not the same bytes")
        code, l, _ = ctx.req("GET", f"/v1/browsers/{bid}/uploads")
        if code != 200 or f"giga-{tag}.txt" not in [f.get("name") for f in (l or {}).get("uploads", [])]:
            raise Fail(f"after a pause and a resume the upload is not listed: {code} {str(l)[:160]}")
        ctx.metric("kept_through_pause", True)

        for p in (path, f"/v1/browsers/{bid}/uploads/giga-{tag}.txt"):
            code, b, _ = ctx.req("DELETE", p)
            if code != 200 or (b or {}).get("deleted") is not True:
                raise Fail(f"DELETE {p} -> {code}: {str(b)[:160]}")
        code, got, _ = ctx.req("GET", path, raw=True)
        if code != 404:
            raise Fail(f"a deleted download still reads ({code})")
    except Fail:
        _record_browser_log(ctx, sid)
        raise
    finally:
        if c:
            c.close()
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if helper:
            ctx.delete(helper)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


# An id no browser has: the routes below answer for it without a browser host.
FILES_NOBODY = "brw_01KX0000000000000000000000"


@check("browsers.files_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_files_contract(ctx):
    """The files routes' request contract, without making a browser (browsers.files makes one): a name that
    leaves the directory, is hidden or is a partial download is refused with 400 bad_name on every route
    before the browser is looked up, an upload with no name with 400 bad_request, and an unknown browser's
    downloads and uploads answer the route's own 404, not the router's "no such route"."""
    nobody = f"/v1/browsers/{FILES_NOBODY}"
    octets = {"Content-Type": "application/octet-stream"}
    want = {
        "download name leaving the directory": ("GET", f"{nobody}/downloads/..%2F..%2Fetc%2Fpasswd", None, 400, "bad_name"),
        "hidden download name": ("GET", f"{nobody}/downloads/.bashrc", None, 400, "bad_name"),
        "delete a partial download": ("DELETE", f"{nobody}/downloads/report.crdownload", None, 400, "bad_name"),
        "delete a hidden upload": ("DELETE", f"{nobody}/uploads/.env", None, 400, "bad_name"),
        "upload name leaving the directory": ("POST", f"{nobody}/uploads?name=..%2Fprofile%2Fx", b"x", 400, "bad_name"),
        "upload with no name": ("POST", f"{nobody}/uploads", b"x", 400, "bad_request"),
        "downloads of an unknown browser": ("GET", f"{nobody}/downloads", None, 404, "not_found"),
        "uploads of an unknown browser": ("GET", f"{nobody}/uploads", None, 404, "not_found"),
        "upload into an unknown browser": ("POST", f"{nobody}/uploads?name=giga.txt", b"x", 404, "not_found"),
    }
    # It starts no browser, so it does not wait for a browser template.
    with browsers_on(ctx, template=False), failure_metric(ctx):
        got = {}
        for name, (method, path, data, status, code) in want.items():
            st, b, _ = ctx.req(method, path, data=data, headers=octets if data is not None else None, retry_503=False)
            got[name] = st
            b = b if isinstance(b, dict) else {}
            if st != status or b.get("code") != code or b.get("error") == "no such route":
                raise Fail(f"{name}: {method} {path} -> {st}: {str(b)[:160]} (want {status} {code}, the route's own answer)")
        ctx.metric("contract", got)
