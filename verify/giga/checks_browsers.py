"""Browsers: a headless Chromium in its own sandbox, driven over an authenticated CDP URL.

One check walks what a user's agent does: create (retry-safe), speak CDP through the tokened
URL, be refused without the token, pause, fail to wake it without the token, resume, rotate the
URL, delete. Where browsers are switched off and the target gives no operator credential, it
asserts the off contract instead: the routes answer 404 exactly like a route that does not exist.

A second creates a browser, kills the browser server inside it and waits for it to come back
by itself with CDP answering. A third opens memory-heavy tabs until the guest runs short of
memory and asserts that one tab's renderer is what dies, while the browser process, the server
and the CDP connection stay. Browsers are off by default: where the target gives an operator
credential, browsers_on() switches them on for these checks.
"""
import base64
import contextlib
import json
import os
import re
import socket
import ssl
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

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


def _health(cdp_url, token=True):
    base = cdp_url.replace("wss://", "https://", 1).replace("ws://", "http://", 1)
    host, _, query = base.partition("/?")
    return _http(f"{host}/v1/health" + (f"?{query}" if token else ""))


def _want(code, b, status, what):
    if code != 200 and code != 201 or not isinstance(b, dict) or b.get("status") != status:
        raise Fail(f"{what} -> {code}: {str(b)[:200]}")
    return b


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
    with browsers_on(ctx):
        _lifecycle(ctx)


def _lifecycle(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers?limit=1")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/browsers -> {code}: {str(b)[:200]}")
    ctx.metric("browsers_enabled", True)

    ctx.reserve()
    key = f"giga-{ctx.run_id}-{os.urandom(4).hex()}"
    body = {"name": f"giga-{os.urandom(4).hex()}"}
    t0 = clock()
    code, made, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False,
                            headers={"Idempotency-Key": key})
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is not built on this target")
    if code != 201 or not isinstance(made, dict) or not str(made.get("id", "")).startswith("brw_"):
        raise Fail(f"create -> {code}: {str(made)[:200]}")
    ctx.time("browser_create", (clock() - t0) * 1000)
    bid, sid, url = made["id"], made.get("sandbox_id"), made.get("cdp_url") or ""
    if sid:
        ctx.adopt(sid)  # the safety net if this check dies before its own delete
    try:
        if made.get("status") != "running" or not url.startswith(("wss://", "ws://")):
            raise Fail(f"create returned status={made.get('status')!r} cdp_url={url[:24]!r}")

        code, again, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, headers={"Idempotency-Key": key})
        if code != 200 or not isinstance(again, dict) or again.get("id") != bid:
            raise Fail(f"same Idempotency-Key -> {code} id={isinstance(again, dict) and again.get('id')}, wanted 200 {bid}")

        edge = _resolves(url)
        if edge:
            t0 = clock()
            product = _cdp_version(url)
            ctx.time("cdp_first_answer", (clock() - t0) * 1000)
            if "Chrome" not in product:
                raise Fail(f"Browser.getVersion product = {product[:80]!r}")
            for label, c in (("no token", _health(url, token=False)),
                             ("wrong token", _http(url.replace("wss://", "https://", 1).split("?")[0] + "v1/health?t=abc.def"))):
                if c == 200:
                    raise Fail(f"{label}: the browser answered 200")
        else:
            ctx.note("preview host does not resolve from this runner: CDP and token checks not made")
        ctx.metric("cdp_checked", edge)

        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=180)
        _want(code, b, "paused", "pause")
        if edge:
            _health(url, token=False)
            code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            _want(code, b, "paused", "an unauthenticated request woke the browser: get")

        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=240)
        _want(code, b, "running", "resume")
        ctx.time("browser_resume", (clock() - t0) * 1000)
        url = b.get("cdp_url") or ""
        if not url:
            raise Fail("resume returned no cdp_url")

        code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True, "ttl_seconds": 300})
        fresh = isinstance(b, dict) and b.get("cdp_url") or ""
        if code != 200 or not fresh or fresh == url:
            raise Fail(f"rotate -> {code}: {str(b)[:80]}")
        if edge:
            if _health(url) == 200:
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


def _wait_template(ctx, deadline):
    """Until a browser template is ready: a create answers 503 browser_template_unavailable before."""
    seen = None
    while True:
        _, rows, _ = ctx.req("GET", "/v1/templates")
        rows = rows.get("rows", []) if isinstance(rows, dict) else rows if isinstance(rows, list) else []
        mine = [t for t in rows if isinstance(t, dict) and str(t.get("name", "")).startswith("steel-browser-")]
        if any(t.get("state") == "ready" for t in mine):
            return
        seen = sorted({str(t.get("state")) for t in mine})
        if time.monotonic() > deadline:
            raise Fail(f"no browser template became ready within {TEMPLATE_READY_S} s (browser templates: {seen or 'none'})")
        time.sleep(10)


@contextlib.contextmanager
def browsers_on(ctx):
    """Browsers switched on for the length of a check, and back to how they were after.

    Already on: nothing is changed. Off: the target's operator credential turns the flag on
    (which also starts the browser template build), the namespace is waited for, and the flag is
    put back in a finally. No credential: Skip. Either way it returns once a browser template is
    ready. A template it caused to be built stays. The flag is global, so a check using this is
    serial: an off-contract check must never run while it is on."""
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
        _wait_template(ctx, time.monotonic() + TEMPLATE_READY_S)
        yield
    finally:
        if restore is False:
            _set_flag(ctx, key, False)


# The Steel server's own process, found by its command line. The bracket keeps the
# pattern from matching the shell that carries it.
_KILL_SERVER = ("for d in /proc/[0-9]*; do tr '\\0' ' ' <$d/cmdline 2>/dev/null | grep -q '[n]ode ./api/build/index.js' "
                "&& { echo ${d#/proc/}; kill -9 ${d#/proc/}; }; done; true")
_SERVER_PID = ("for d in /proc/[0-9]*; do tr '\\0' ' ' <$d/cmdline 2>/dev/null | grep -q '[n]ode ./api/build/index.js' "
               "&& echo ${d#/proc/}; done; true")


@check("browsers.survive", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_survive(ctx):
    """A browser comes back by itself after its browser server is killed."""
    with browsers_on(ctx):
        _survive(ctx)


def _survive(ctx):
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-{os.urandom(4).hex()}"},
                            timeout=240, retry_503=False)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running":
        raise Fail(f"create -> {code}: {str(made)[:200]}")
    bid, sid = made["id"], made.get("sandbox_id")
    if sid:
        ctx.adopt(sid)
    try:
        before, _, _ = ctx.exec(sid, _SERVER_PID)
        if not before.strip():
            raise Fail("no Steel server process in the guest")
        ctx.exec(sid, _KILL_SERVER)
        t0 = clock()
        seen = set()
        while True:
            code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            status = b.get("status") if isinstance(b, dict) else code
            seen.add(status)
            after, _, _ = ctx.exec(sid, _SERVER_PID, check_rc=False)
            if status == "running" and after.strip() and after.split() != before.split():
                break
            if clock() - t0 > 90:
                raise Fail(f"the browser did not come back within 90 s after its server was killed (seen {sorted(map(str, seen))})")
            time.sleep(1)
        ctx.time("browser_server_back", (clock() - t0) * 1000)
        ctx.metric("unresponsive_seen", "unresponsive" in seen)

        code, c, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"ttl_seconds": 300})
        url = isinstance(c, dict) and c.get("cdp_url") or ""
        if code != 200 or not url:
            raise Fail(f"cdp-url after the restart -> {code}: {str(c)[:160]}")
        if _resolves(url) and "Chrome" not in _cdp_version(url):
            raise Fail("CDP does not answer through the URL after the restart")
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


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
MEM_ALIVE_WAIT_S = 30  # CDP answering again on the same socket after the kill

# Each Chromium browser process, renderer and the Steel server with its oom_score_adj. The
# exec's own shell carries this text in its command line but starts with "sh", so it never
# matches the server's pattern.
_MEM_PROCS = (
    "for d in /proc/[0-9]*; do p=${d#/proc/}; c=$(cat $d/comm 2>/dev/null) || continue; "
    "a=$(cat $d/oom_score_adj 2>/dev/null); l=$(tr '\\0' ' ' <$d/cmdline 2>/dev/null); "
    "case \"$c\" in chromium|chrome) case \"$l\" in *--type=renderer*) echo \"renderer $p $a\";; "
    "*--type=*) ;; *) echo \"browser $p $a\";; esac;; esac; "
    "case \"$l\" in node\\ ./api/build/index.js*) echo \"server $p $a\";; esac; done; true")

# In the guest, with node (the image's): open MEM_TABS tabs through Steel's CDP port, each
# holding MEM_TAB_MB of random bytes (zram cannot shrink them), one every MEM_GAP_S, until a
# tab crashes; ask Browser.getVersion every second on the same socket throughout; note every
# renderer pid seen. One line per event in /tmp/giga-mem.log, epoch ms first.
_MEM_DRIVER = r"""const fs = require('fs');
const [TABS, MB, GAP] = process.argv.slice(2).map(Number);
const log = (s) => fs.appendFileSync('/tmp/giga-mem.log', `${Date.now()} ${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const page = (i) => 'data:text/html,' + encodeURIComponent(`<title>heavy ${i}</title><script>
let x = ${(Math.random() * 4294967295) >>> 0 || 1}; const keep = [];
for (let c = 0; c < ${MB} / 16; c++) { const a = new Uint32Array(4 << 20);
  for (let i = 0; i < a.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; a[i] = x; } keep.push(a); }
window.keep = keep; document.title = 'held ${i}';</script>`);
const seen = new Set();
setInterval(() => {
  for (const p of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(p) || seen.has(p)) continue;
    try {
      if (/^chrom/.test(fs.readFileSync(`/proc/${p}/comm`, 'latin1'))
        && fs.readFileSync(`/proc/${p}/cmdline`, 'latin1').includes('--type=renderer')) { seen.add(p); log(`renderer ${p}`); }
    } catch {}
  }
}, 500);
const ws = new WebSocket('ws://127.0.0.1:3000/');
let id = 0, crashed = 0;
const pend = new Map();
const call = (method, params = {}, ms = 20000) => new Promise((res) => {
  const i = ++id;
  const t = setTimeout(() => { pend.delete(i); res(null); }, ms);
  pend.set(i, (r) => { clearTimeout(t); res(r); });
  ws.send(JSON.stringify({ id: i, method, params }));
});
ws.onmessage = (m) => {
  let r; try { r = JSON.parse(m.data); } catch { return; }
  if (r.id && pend.has(r.id)) { const f = pend.get(r.id); pend.delete(r.id); f(r); return; }
  if (r.method === 'Target.targetCrashed') { crashed++; log(`crashed ${r.params.targetId}`); }
};
ws.onclose = () => { log('closed'); process.exit(3); };
ws.onerror = () => log('error');
ws.onopen = async () => {
  log('open');
  (async () => { for (;;) { const r = await call('Browser.getVersion', {}, 5000); log(r && r.result && r.result.product ? 'alive' : 'noanswer'); await sleep(1000); } })();
  await call('Target.setDiscoverTargets', { discover: true });
  for (let i = 0; i < TABS && !crashed; i++) {
    const r = await call('Target.createTarget', { url: page(i) });
    log(`tab ${i} ${r && r.result ? r.result.targetId : 'none'}`);
    await sleep(GAP * 1000);
  }
  log('done');
};
"""

_MEM_START = ("cat > /tmp/giga-mem.js <<'GIGAMEM'\n" + _MEM_DRIVER + "GIGAMEM\n"
              f"rm -f /tmp/giga-mem.log; setsid nohup node /tmp/giga-mem.js {MEM_TABS} {MEM_TAB_MB} {MEM_GAP_S} "
              ">/tmp/giga-mem.out 2>&1 </dev/null & echo $! > /tmp/giga-mem.pid")
_MEM_STOP = "kill $(cat /tmp/giga-mem.pid 2>/dev/null) 2>/dev/null; true"
# Everything one look needs: the guard's lines since the start, the kernel's OOM kills, the driver's log.
_MEM_LOOK = ("tail -n +$(( {n} + 1 )) /run/pt/events 2>/dev/null; echo ---; "
             "dmesg 2>/dev/null | grep -E 'Killed process [0-9]+' | tail -5; echo ---; cat /tmp/giga-mem.log 2>/dev/null; true")

_GUARD_ACT = re.compile(r"\b(slowed|paused|stopped) (\S+) \(pid (\d+)")
_KERNEL_KILL = re.compile(r"Killed process (\d+) \((\S+)\)")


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
    """Why the browser is not marked for memory pressure (None when it is): the server never a
    victim (-1000), the browser process not marked to go first, every tab's renderer marked."""
    if len(procs["server"]) != 1 or len(procs["browser"]) != 1:
        return f"want one server and one browser process, found {procs}"
    if procs["server"][0][1] != -1000:
        return f"the server's oom_score_adj is {procs['server'][0][1]}, want -1000"
    if procs["browser"][0][1] > 0 or procs["browser"][0][1] == -1000:
        return f"the browser process's oom_score_adj is {procs['browser'][0][1]}, want 0"
    if not procs["renderer"] or any(a <= 0 for _, a in procs["renderer"]):
        return f"a renderer is not marked to go first (oom_score_adj over 0): {procs['renderer']}"
    return None


def _mem_look(out):
    """(guard actions [(verb, comm, pid)], kernel kills [(pid, comm)], driver log [(ms, word, rest)])."""
    events, _, rest = out.partition("---\n")
    kernel, _, log = rest.partition("---\n")
    acts = [(m.group(1), m.group(2), int(m.group(3))) for m in _GUARD_ACT.finditer(events)]
    kills = [(int(m.group(1)), m.group(2)) for m in _KERNEL_KILL.finditer(kernel)]
    lines = []
    for line in log.splitlines():
        ms, _, tail = line.partition(" ")
        word, _, arg = tail.partition(" ")
        if ms.isdigit():
            lines.append((int(ms), word, arg))
    return acts, kills, lines


def _mem_verdict(before, after, renderers, acts, kills, log, kernel_before=()):
    """None when the run shows what a user needs; else what went wrong. before/after are
    _mem_procs listings, renderers every renderer pid seen, acts/kills/log from _mem_look."""
    keep = {before["server"][0][0]: "the server", before["browser"][0][0]: "the browser process"}
    kills = [k for k in kills if k not in kernel_before]
    for verb, comm, pid in acts:
        if pid in keep:
            return f"the guard {verb} {keep[pid]} ({comm}, pid {pid})"
    for pid, comm in kills:
        if pid in keep:
            return f"the kernel killed {keep[pid]} ({comm}, pid {pid})"
    if any(w == "closed" for _, w, _ in log):
        return "the CDP connection closed"
    killed = [pid for verb, _, pid in acts if verb == "stopped"] + [pid for pid, _ in kills]
    if not killed:
        return "nothing was killed"
    if any(pid not in renderers for pid in killed):
        return f"killed {killed}, not only renderers (renderers seen: {sorted(renderers)})"
    for role in ("server", "browser"):
        if [p for p, _ in after[role]] != [p for p, _ in before[role]]:
            return f"{keep[before[role][0][0]]} changed: {before[role]} -> {after[role]}"
    crash = next((ms for ms, w, _ in log if w == "crashed"), None)
    if crash is not None and not any(w == "alive" and ms > crash for ms, w, _ in log):
        return "Browser.getVersion did not answer again on the same connection after the tab died"
    return None


@check("browsers.memory_pressure", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_memory_pressure(ctx):
    """Memory-heavy tabs past what the guest holds: one tab's renderer dies, the browser
    process, the server and the CDP connection stay, and the browser answers again."""
    with browsers_on(ctx):
        _memory_pressure(ctx)


def _memory_pressure(ctx):
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-{os.urandom(4).hex()}"},
                            timeout=240, retry_503=False)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running":
        raise Fail(f"create -> {code}: {str(made)[:200]}")
    bid, sid = made["id"], made.get("sandbox_id")
    if sid:
        ctx.adopt(sid)
    try:
        t0 = clock()
        while True:  # the recipe marks Chromium's processes every 2 s
            before = _mem_procs(ctx.exec(sid, _MEM_PROCS)[0])
            problem = _mem_marks_problem(before)
            if problem is None:
                break
            if clock() - t0 > 20:
                raise Fail(f"the browser is not marked for memory pressure: {problem}")
            time.sleep(2)
        n = int((ctx.exec(sid, "wc -l < /run/pt/events 2>/dev/null || echo 0")[0].strip() or "0"))
        _, kernel_before, _ = _mem_look(ctx.exec(sid, _MEM_LOOK.format(n=n))[0])
        renderers = {p for p, _ in before["renderer"]}
        ctx.exec(sid, _MEM_START)
        t0 = clock()
        acts, kills, log = [], [], []
        while True:
            out, _, _ = ctx.exec(sid, _MEM_LOOK.format(n=n), timeout_ms=60000, check_rc=False)
            acts, kills, log = _mem_look(out)
            renderers |= {int(a) for _, w, a in log if w == "renderer" and a.isdigit()}
            new_kills = [k for k in kills if k not in kernel_before]
            if any(v == "stopped" for v, _, _ in acts) or new_kills or any(w == "closed" for _, w, _ in log):
                break
            if clock() - t0 > MEM_KILL_WAIT_S:
                tabs = sum(1 for _, w, _ in log if w == "tab")
                silent = sum(1 for _, w, _ in log if w == "noanswer")
                raise Fail(f"nothing was killed within {MEM_KILL_WAIT_S} s of opening {tabs} heavy tabs "
                           f"({silent} pings unanswered; guard: {acts[-3:]})")
            time.sleep(3)
        ctx.time("memory_victim_after", (clock() - t0) * 1000)
        t1 = clock()
        while not any(w == "closed" for _, w, _ in log):
            crash = next((ms for ms, w, _ in log if w == "crashed"), None)
            if crash is not None and any(w == "alive" and ms > crash for ms, w, _ in log):
                break
            if clock() - t1 > MEM_ALIVE_WAIT_S:
                break
            time.sleep(2)
            acts, kills, log = _mem_look(ctx.exec(sid, _MEM_LOOK.format(n=n), check_rc=False)[0])
        after = _mem_procs(ctx.exec(sid, _MEM_PROCS)[0])
        verdict = _mem_verdict(before, after, renderers, acts, kills, log, kernel_before=kernel_before)
        ctx.metric("tabs_opened", sum(1 for _, w, _ in log if w == "tab"))
        ctx.metric("pings_unanswered", sum(1 for _, w, _ in log if w == "noanswer"))
        ctx.metric("killed_by", "guard" if any(v == "stopped" for v, _, _ in acts) else "kernel")
        if verdict:
            raise Fail(verdict)
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"after the tab died the browser reads {code} {str(b)[:160]}, want running")
    finally:
        if sid:
            with contextlib.suppress(Exception):
                ctx.exec(sid, _MEM_STOP, check_rc=False)
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
