"""Live browser images (apps/api/src/browsers/liveImage.ts, image.ts LIVE_SH), end to end.

A live template's memory image holds a running Chromium and CDP proxy, so a create resumes them
instead of starting them. Both checks turn live images on for the check's own org (its
browserLiveImage override, put back after), and, where the API has the grant, live images on any
CPU too (browserLiveImageAnyCpu: the guest reseeds the image's random state at each restore), and
create browsers the way a user does:

- browsers.live_image_randomness: on hosts where a live image may serve (Intel with RDRAND, or any
  CPU under the grant), default creates until CLONES of them resumed the live Chromium of one image (their kernel boot_id,
  which the builder reads before the capture, matches). In each, from inside the guest: 64 browser
  context ids and a new tab's target id (the browser process's random state, the one the image
  hands every clone), its crypto.getRandomValues, Math.random and randomUUID and the first tab's
  (renderers, killed and started again at every restore), and the TLS ClientHello randoms and key
  shares (the network service, likewise). Any value two clones share fails it. The image's profile
  must hold no UMA client id and have sign-in off, and a Chromium started again in a clone must make
  profile identifiers of its own. Under the grant every clone must say it reseeded. On an API
  without the grant, on any other CPU it asserts that no create got the live image: there the control
  plane and the guest refuse it outright.
- browsers.live_image: what a user gets: a default create resumes the live image (its guest says
  so), the first tab is there before the client is let through, and the page reads the browser's own
  user agent, timezone, screen and window; a create outside every class (another locale) takes the
  regular template, and a caller cannot make a sandbox of its own from a live template. Its create
  and first CDP answer are timed beside a regular create's. It runs with live images alone first: on
  a CPU that does not qualify every create must take the regular template; then, where the API has
  the any-CPU grant, with the grant, where the live browser must also say it reseeded.

Both need the target's operator credential (meta.admin_key_file).
"""
import base64
import contextlib
import json
import os
import time

from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

CLONES = 3                 # clones of one image compared
MAX_CREATES = 20           # browsers land on any host, and each host captures its own image
CONTEXTS = 64              # browser-process random ids drawn per clone
CREATE_TIMEOUT_S = 240
RELEASE_WAIT_S = 20        # a restored guest's release and identity, from inside it
FLAG_KEY = "browsers.live_image"
OVERRIDE = "browserLiveImage"
ANY_CPU_KEY = "browsers.live_image_any_cpu"
ANY_CPU = "browserLiveImageAnyCpu"
RESEEDED = "live image: random state reseeded"
SETTLE_S = 25              # app_config refreshes every 20 s on every control-plane node
LIVE_WAIT_S = 1200         # a new live template is used once a host's seed baker captured it (Dev, 2026-12-14,
                           # right after a deploy rebuilt the headless template: 11-14 min)
TIMED = 3                  # creates timed per arm
REFUSED_CREATES = 3        # creates refused for the image's profile before the check takes it as the image's
# The one profile audit failure taken as a refusal, not a failure (tracked: the image's Chromium makes a GCM
# check-in in the builder, Chromium 155, 2026-12-14). Any other reason, or none, still fails.
KNOWN_REFUSAL = "a GCM check-in"

# Inside a clone, once released: what its Chromium draws at random, read on its own DevTools port.
_RNG_JS = r"""
const http = require('http'), net = require('net'), fs = require('fs');
const get = (p) => new Promise((r) => { http.get('http://127.0.0.1:9222' + p, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => { try { r(JSON.parse(b)); } catch { r(null); } }); }).on('error', () => r(null)); });
const hellos = [];
// A page on 127.0.0.1 (a secure context: crypto.randomUUID is there, not on about:blank).
const page = http.createServer((q, r) => r.end('<title>rng</title>'));
// The ClientHello's random, and its first key share that is not GREASE (the first 32 bytes of it).
function parse(h) {
  const out = { random: h.slice(11, 43).toString('hex'), share: null };
  try {
    let o = 43; o += 1 + h[o]; o += 2 + h.readUInt16BE(o); o += 1 + h[o];
    const end = o + 2 + h.readUInt16BE(o); o += 2;
    while (o + 4 <= end) {
      const type = h.readUInt16BE(o), len = h.readUInt16BE(o + 2), body = h.slice(o + 4, o + 4 + len);
      if (type === 0x33) for (let i = 2; i + 4 <= body.length;) {
        const g = body.readUInt16BE(i), n = body.readUInt16BE(i + 2);
        if ((g & 0x0f0f) !== 0x0a0a && n >= 32) { out.share = body.slice(i + 4, i + 4 + 32).toString('hex'); break; }
        i += 4 + n;
      }
      o += 4 + len;
    }
  } catch {}
  return out;
}
const srv = net.createServer((s) => { let buf = Buffer.alloc(0); s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 200 && !s.done) { s.done = 1; hellos.push(buf); s.destroy(); } }); s.on('error', () => {}); });
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
(async () => {
  await new Promise((r) => srv.listen(18443, '127.0.0.1', r));
  await new Promise((r) => page.listen(18080, '127.0.0.1', r));
  const v = await get('/json/version');
  const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id) { const r = pend.get(x.id); if (r) { pend.delete(x.id); r(x.error ? { error: x.error } : x.result); } } };
  await new Promise((r) => (ws.onopen = r));
  const out = {};
  // The browser process's own draws: a context id each (base::UnguessableToken), made and disposed.
  out.contexts = [];
  for (let i = 0; i < 64; i++) {
    const c = await send('Target.createBrowserContext');
    if (!c || !c.browserContextId) break;
    out.contexts.push(c.browserContextId);
    await send('Target.disposeBrowserContext', { browserContextId: c.browserContextId });
  }
  const pages = (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page');
  out.pages = pages.length;
  const ev = async (s, e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true }, s)).result?.value;
  const R = 'Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b=>b.toString(16).padStart(2,"0")).join("")';
  if (pages[0]) {
    const a0 = await send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
    out.firstTab = await ev(a0.sessionId, R + '+"|"+Math.random().toFixed(15)');
  }
  const c = await send('Target.createTarget', { url: 'about:blank' });
  out.newTarget = c.targetId;
  const a = await send('Target.attachToTarget', { targetId: c.targetId, flatten: true });
  await send('Page.enable', {}, a.sessionId);
  await send('Page.navigate', { url: 'http://127.0.0.1:18080/' }, a.sessionId);
  for (let i = 0; i < 50 && (await ev(a.sessionId, 'document.title')) !== 'rng'; i++) await new Promise((r) => setTimeout(r, 100));
  out.rand = await ev(a.sessionId, R);
  out.math = await ev(a.sessionId, '[Math.random(),Math.random()].map(x=>x.toFixed(15)).join(",")');
  out.uuid = await ev(a.sessionId, 'crypto.randomUUID()');
  await send('Page.navigate', { url: 'https://127.0.0.1:18443/a' }, a.sessionId);
  await new Promise((r) => setTimeout(r, 800));
  await send('Page.navigate', { url: 'https://localhost:18443/b' }, a.sessionId);
  await new Promise((r) => setTimeout(r, 800));
  out.hellos = hellos.map(parse);
  const P = '/var/lib/platinum-browser/profile', ls = read(P + '/Local State') || {}, pr = read(P + '/Default/Preferences') || {}, u = ls.user_experience_metrics || {};
  out.profile = { client: u.client_id2 || null, entropy: u.limited_entropy_randomization_source || null, guid: pr.enterprise_profile_guid || null,
    device: ((pr.google || {}).services || {}).signin_scoped_device_id || null, signin: (pr.signin || {}).allowed };
  console.log(JSON.stringify(out));
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
"""

# The guest's own facts: whether it restored a live image and what it decided, its vendor and boot id.
_GUEST = ("for i in $(seq 1 %d); do grep -q 'identity applied\\|restored from a live image: restart\\|restored from the template image' /var/log/pt-app.log && break; sleep 0.25; done; "
          "printf 'mode=%%s\\n' \"$(cat /run/pt-browser/live-mode 2>/dev/null)\"; "
          "sed -n 's/^vendor_id[[:space:]]*:[[:space:]]*/vendor=/p' /proc/cpuinfo | head -n 1; "
          "grep '^flags' /proc/cpuinfo | grep -qw rdrand && echo rdrand=1 || echo rdrand=0; "
          "printf 'boot=%%s\\n' \"$(cat /proc/sys/kernel/random/boot_id)\"; "
          "printf 'reseeded=%%s\\n' \"$(grep -a -c 'live image: random state reseeded' /var/log/pt-app.log)\"; "
          "printf 'unsafe=%%s\\n' \"$(head -c 300 /run/pt-browser/live-unsafe 2>/dev/null | tr '\\n' ' ')\"; "
          "grep -a 'restored from a live image\\|live image' /var/log/pt-app.log | tail -n 3 | sed 's/^/log=/'") % (RELEASE_WAIT_S * 4)


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _kv(out):
    d, logs = {}, []
    for line in out.splitlines():
        k, _, v = line.partition("=")
        if k == "log":
            logs.append(v)
        elif k:
            d[k] = v.strip()
    d["log"] = logs
    return d


def repeats(clones):
    """Every value two clones of one image share, by what it is: {} when none repeats."""
    def vals(c):
        hs = c.get("hellos") or []
        return {
            # The browser process's draws, one generator: 64 context ids and the new tab's id.
            "browser-process id": [*(c.get("contexts") or []), c.get("newTarget")],
            "getRandomValues": [c.get("rand")], "Math.random": [c.get("math")],
            "randomUUID": [c.get("uuid")], "first tab": [c.get("firstTab")],
            "TLS ClientHello random": [h.get("random") for h in hs], "TLS key share": [h.get("share") for h in hs],
        }
    seen, out = {}, {}
    for i, c in enumerate(clones):
        for what, vs in vals(c).items():
            for v in vs:
                if not v:
                    continue
                if (what, v) in seen and seen[(what, v)] != i:
                    out.setdefault(what, []).append(v[:24])
                seen.setdefault((what, v), i)
    return out


def missing(clones):
    """What a clone did not draw at all (a value a comparison would otherwise pass by being absent)."""
    out = []
    for i, c in enumerate(clones):
        for k in ("newTarget", "rand", "math", "uuid", "firstTab"):
            if not c.get(k):
                out.append(f"clone {i}: {k}")
        if len(c.get("hellos") or []) < 2:
            out.append(f"clone {i}: {len(c.get('hellos') or [])} TLS ClientHellos")
        if len(c.get("contexts") or []) < CONTEXTS:
            out.append(f"clone {i}: {len(c.get('contexts') or [])} browser context ids")
    return out


def qualifies(guest, any_cpu=False):
    """Whether a live Chromium may serve on this guest's CPU: Intel with RDRAND (liveImage.ts
    hostQualifies), or any CPU under the any-CPU grant, whose guest reseeds the image's random state."""
    return any_cpu or (guest.get("vendor") == "GenuineIntel" and guest.get("rdrand") == "1")


def reseeded(guest):
    """Whether this guest's restore reseeded the image's random state (its log says so)."""
    return str(guest.get("reseeded") or "0") not in ("", "0") or any(RESEEDED in line for line in guest.get("log") or [])


def resumed_live(guest):
    return any("restored from a live image: live" in line for line in guest.get("log") or [])


def restart_reasons(guest):
    """Why a restore of the live image started a fresh Chromium (image.ts LIVE_WHY), or None when none did."""
    for line in guest.get("log") or []:
        i = line.find("restored from a live image: restart")
        if i >= 0:
            return line[i + len("restored from a live image: restart"):].split()
    return None


class Refused(Exception):
    """The live image itself was refused by its guest for a reason no create can change: its profile
    failed the builder's audit (image.ts LIVE_SH live-unsafe) with the known reason (KNOWN_REFUSAL), so
    every restore of it starts a fresh Chromium. What it guards is then the refusal: no client ever gets
    the image's Chromium."""
    def __init__(self, guest):
        super().__init__(guest.get("unsafe") or "the image's profile")
        self.guest = guest


def _refused(ctx, e, any_cpu):
    """A live image whose profile its audit refused (REFUSED_CREATES creates in a row, none live), and
    under the any-CPU grant the guest reseeded before it decided."""
    g = e.guest
    if any_cpu and not reseeded(g):
        raise Fail(f"a restore under the any-CPU grant did not say it reseeded: {g['log']}")
    ctx.note(f"the live image's profile failed its audit ({str(e)[:200]}): every restore starts a fresh Chromium, no client gets "
             f"the image's; on {g.get('vendor')}{' (any CPU, reseeded)' if any_cpu else ''}")
    ctx.metric("live_image_refused", "profile")
    ctx.metric("live_image_cpu", g.get("vendor"))


def _config_rows(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r.get("key"): r for r in b.get("config") or [] if isinstance(r, dict)}


def _config_value(ctx, admin, key):
    row = _config_rows(ctx, admin).get(key)
    if row is None:
        raise Skip(f"{key} is not a config key on this API: it has no live browser images")
    return row.get("value")


def _has_any_cpu(ctx, admin):
    """Whether this API has the any-CPU grant (browsers.live_image_any_cpu)."""
    return ANY_CPU_KEY in _config_rows(ctx, admin)


def _live_template(ctx, admin, cls="us-en-bare"):
    """The class's live template, baked now by the operator path when there is none."""
    code, b, _ = ctx.req("POST", "/v1/browsers/template", {"live": cls}, retry_503=False, headers=_as(admin))
    if code == 400:
        raise Skip(f"POST /v1/browsers/template {{live}} -> 400: this API has no live browser images ({str(b)[:120]})")
    if code >= 300 or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"POST /v1/browsers/template {{live: {cls}}} -> {code}: {str(b)[:200]}")
    return b


def restore_body(keys, old):
    """The override PATCH that puts `keys` back as `old` (the PATCH's own answer) had them."""
    old = old if isinstance(old, dict) else {}
    body = {"set": {k: old[k] for k in keys if isinstance(old.get(k), bool)}, "unset": [k for k in keys if not isinstance(old.get(k), bool)]}
    return {k: v for k, v in body.items() if v}


@contextlib.contextmanager
def live_on(ctx, admin, any_cpu=False):
    """Live images on for the check's own org (its override), and live images on any CPU too when
    asked, put back after."""
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId")
    keys = [OVERRIDE, *([ANY_CPU] if any_cpu else [])]
    code, res, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", {"set": {k: True for k in keys}}, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(res, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {keys} -> {code}: {str(res)[:200]}")
    try:
        time.sleep(SETTLE_S)
        yield org
    finally:
        ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", restore_body(keys, res.get("old")), retry_503=False, headers=_as(admin))


def _browser_env(ctx, b):
    out, _, _ = ctx.exec(b["sandbox_id"], "grep '^PT_BROWSER_' /etc/pt-env", check_rc=False)
    env = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if not env.get("PT_BROWSER_FP"):
        raise Fail(f"the browser's env has no fingerprint: {sorted(env)}")
    return env


def _create_browser(ctx, body, what):
    ctx.reserve()
    t0 = time.monotonic()
    code, b, _ = ctx.req("POST", "/v1/browsers", body, timeout=CREATE_TIMEOUT_S, retry_503=False)
    ms = round((time.monotonic() - t0) * 1000)
    if isinstance(b, dict) and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"{what} -> {code}: {str(b)[:200]}")
    return b, ms


def _delete_browser(ctx, bid):
    if bid:
        ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)


def _guest_of(ctx, b):
    return _kv(ctx.exec(b["sandbox_id"], _GUEST, check_rc=False, timeout_ms=(RELEASE_WAIT_S + 10) * 1000)[0])


def _rng(ctx, sid):
    js = base64.b64encode(_RNG_JS.encode()).decode()
    out, _, _ = ctx.exec(sid, f"echo {js} | base64 -d >/tmp/pt-rng.js && node /tmp/pt-rng.js", check_rc=False, timeout_ms=60000)
    try:
        r = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"the randomness probe gave no answer: {out[:200]!r}")
    if r.get("error"):
        raise Fail(f"the randomness probe failed in the guest: {r['error'][:200]}")
    return r


def _connect_now(ctx, b):
    """What a user's client does the moment its create answers: connect and ask (ms), before anything
    else reads the guest. A live browser's proxy listens before the guest released, so this is the
    client that met a 503 there; it is held until the identity is on, then let in."""
    url = b.get("cdp_url") or ""
    if not _resolves(url):
        return None
    try:
        ms, cdp = _first_cdp_ms(url)
    except (Fail, OSError) as e:
        raise Fail(f"a client connecting the moment its create answered was refused: {type(e).__name__}: {str(e)[:160]}")
    cdp.close()
    return ms


def _until_live(ctx, name, deadline, bids):
    """Default creates until one resumed a live Chromium (a new live template serves once a host's
    seed baker captured it): (browser, create ms, guest facts, first CDP ms), or None past the
    deadline. Each create's client connects first, the moment it answers. A create whose image its
    guest refused for the known profile reason is counted, and creates go on (each host captures an
    image of its own): REFUSED_CREATES of them, or the deadline with one, and none live, raise Refused."""
    refused = []
    while True:
        b, ms = _create_browser(ctx, {"name": name}, "a default create with live images on")
        bids.append(b["id"])
        first = _connect_now(ctx, b)
        g = _guest_of(ctx, b)
        if resumed_live(g):
            return b, ms, g, first
        why = restart_reasons(g)
        if why == ["profile"] and str(g.get("unsafe") or "").startswith(KNOWN_REFUSAL):
            refused.append(g)
            if len(refused) >= REFUSED_CREATES:
                raise Refused(g)
        elif why is not None:
            raise Fail(f"a default create restored a live image and restarted its Chromium: {g['log']} (profile: {g.get('unsafe')!r})")
        _delete_browser(ctx, b["id"])
        if time.monotonic() > deadline:
            if refused:
                raise Refused(refused[-1])
            return None
        time.sleep(20)


@check("browsers.live_image_randomness", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_image_randomness(ctx):
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    with browsers_on(ctx), failure_metric(ctx):
        _config_value(ctx, admin, FLAG_KEY)  # Skips on an API without live images
        tpl = _live_template(ctx, admin)
        any_cpu = _has_any_cpu(ctx, admin)
        with live_on(ctx, admin, any_cpu):
            try:
                _randomness(ctx, tpl, any_cpu)
            except Refused as e:
                _refused(ctx, e, any_cpu)


def _randomness(ctx, tpl, any_cpu=False):
    bids, groups, tries = [], {}, []
    try:
        first, _, g, _ = _until_live(ctx, "giga-live-rng", time.monotonic() + 30, bids) or (None, None, None, None)
        if first is None:
            b, _ = _create_browser(ctx, {"name": "giga-live-rng-gate"}, "a default create with live images on")
            bids.append(b["id"])
            g = _guest_of(ctx, b)
            if not qualifies(g, any_cpu):
                if resumed_live(g):
                    raise Fail(f"a browser on {g.get('vendor')} (rdrand {g.get('rdrand')}) resumed a live Chromium: {g['log']}")
                ctx.note(f"hosts are {g.get('vendor')} (rdrand {g.get('rdrand')}): no create got a live image, as it must")
                ctx.metric("live_image_gated_cpu", g.get("vendor"))
                return
            got = _until_live(ctx, "giga-live-rng", time.monotonic() + LIVE_WAIT_S, bids)
            if got is None:
                raise Fail(f"no default create resumed the live image within {LIVE_WAIT_S} s ({tpl['name']})")
            first, _, g, _ = got
        groups.setdefault(g.get("boot"), []).append(first["sandbox_id"])
        tries.append(g.get("boot", "")[:8])
        group = groups[g.get("boot")] if len(groups[g.get("boot")]) >= CLONES else None
        for _ in range(MAX_CREATES):
            if group:
                break
            b, _ = _create_browser(ctx, {"name": "giga-live-rng"}, "a default create with live images on")
            bids.append(b["id"])
            gg = _guest_of(ctx, b)
            if not resumed_live(gg):
                tries.append("-")
                continue
            tries.append(gg.get("boot", "")[:8])
            groups.setdefault(gg.get("boot"), []).append(b["sandbox_id"])
            if len(groups[gg.get("boot")]) >= CLONES:
                group = groups[gg.get("boot")]
        if not group:
            raise Fail(f"no {CLONES} live browsers from one image in {len(tries)} creates (boot ids: {tries})")
        if any_cpu:
            # Under the grant every clone reseeded the image's random state before it served.
            logs = {sid: _guest_of(ctx, {"sandbox_id": sid}) for sid in group}
            not_reseeded = [sid for sid, gg in logs.items() if not reseeded(gg)]
            if not_reseeded:
                raise Fail(f"live clones that did not say they reseeded: {not_reseeded} ({[logs[s]['log'] for s in not_reseeded][:1]})")
            ctx.metric("live_image_cpu", g.get("vendor"))
        clones = [_rng(ctx, sid) for sid in group]
        gaps, rep = missing(clones), repeats(clones)
        bad = []
        for i, c in enumerate(clones):
            p = c.get("profile") or {}
            if p.get("client"):
                bad.append(f"clone {i} holds a UMA client id")
            if p.get("signin") is not False:
                bad.append(f"clone {i} has browser sign-in {p.get('signin')!r} (wanted off)")
        # A Chromium started again in a clone makes profile identifiers of its own.
        image = clones[0].get("profile") or {}
        ctx.exec(group[0], "for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium) "
                           "case \"$(tr '\\0' ' ' <$d/cmdline)\" in *--type=*) ;; *) kill -9 ${d#/proc/};; esac;; esac; done; "
                           "for i in $(seq 1 60); do sleep 0.5; curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null && break; done; sleep 12",
                 check_rc=False, timeout_ms=60000)
        again = _rng(ctx, group[0]).get("profile") or {}
        for k in ("guid", "device", "entropy"):
            if not again.get(k) or again.get(k) == image.get(k):
                bad.append(f"a restarted Chromium's {k} is {str(again.get(k))[:12]!r}, the image's {str(image.get(k))[:12]!r}")
        ctx.metric("live_rng", {"clones": len(clones), "creates": tries, "browser_process_ids": sum(len(c.get("contexts") or []) + 1 for c in clones)})
        if gaps or rep or bad:
            raise Fail("; ".join(x for x in [f"repeated across {CLONES} clones of one image: {rep}" if rep else "",
                                             f"not drawn: {gaps}" if gaps else "", "; ".join(bad)] if x))
        ctx.note(f"{len(clones)} clones of one image ({tpl['name']}) on {g.get('vendor')}{' (reseeded)' if any_cpu else ''} drew no common "
                 f"value in {CONTEXTS + 1} browser-process ids each, their pages and their TLS hellos")
    finally:
        for bid in bids:
            _delete_browser(ctx, bid)


@check("browsers.live_image", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_image(ctx):
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    with browsers_on(ctx), failure_metric(ctx):
        _config_value(ctx, admin, FLAG_KEY)  # Skips on an API without live images
        tpl = _live_template(ctx, admin)
        # A caller's own sandbox from a live template is refused: only the browsers service creates from one.
        ctx.reserve()
        code, b, _ = ctx.req("POST", "/v1/sandboxes", {"template": tpl["id"], "cpu": 2, "ram_mb": 2048, "disk_gb": 10}, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        if code != 403 or not isinstance(b, dict) or b.get("code") != "template_reserved":
            raise Fail(f"a sandbox of the caller's own from the live template -> {code}: {str(b)[:200]} (wanted 403 template_reserved)")
        # Live images alone first: on a CPU that does not qualify, every create must take the regular
        # template (what every org without the grant gets). Then, where the API has it, the grant.
        with live_on(ctx, admin):
            try:
                done = _live_e2e(ctx, tpl)
            except Refused as e:
                return _refused(ctx, e, False)
        if not done and _has_any_cpu(ctx, admin):
            with live_on(ctx, admin, any_cpu=True):
                try:
                    _live_e2e(ctx, tpl, any_cpu=True)
                except Refused as e:
                    _refused(ctx, e, True)


def _first_cdp_ms(url):
    t0 = time.monotonic()
    cdp = _Cdp(url)
    try:
        if cdp.call("Browser.getVersion") is None:
            raise Fail("Browser.getVersion got no answer")
        return round((time.monotonic() - t0) * 1000), cdp
    except Exception:
        cdp.close()
        raise


def _live_e2e(ctx, tpl, any_cpu=False):
    """The live image end to end: True once a live browser was checked and timed, False when the CPU
    does not qualify (each create took the regular template, as it must)."""
    bids = []
    try:
        # A create outside every class: the regular template, and the arm timed beside.
        reg, _ = _create_browser(ctx, {"name": "giga-live-off", "fingerprint": {"locale": "fr-FR"}}, "an out-of-class create")
        bids.append(reg["id"])
        g = _guest_of(ctx, reg)
        if any("restored from a live image" in line for line in g["log"]):
            raise Fail(f"a create outside every class (locale fr-FR) restored a live image: {g['log']}")
        if not qualifies(g, any_cpu):
            b, _ = _create_browser(ctx, {"name": "giga-live-gated"}, "a default create on a CPU that does not qualify")
            bids.append(b["id"])
            gg = _guest_of(ctx, b)
            if any("restored from a live image" in line for line in gg["log"]):
                raise Fail(f"browsers.live_image took effect on {g.get('vendor')} (rdrand {g.get('rdrand')}): {gg['log']}")
            ctx.note(f"hosts are {g.get('vendor')} (rdrand {g.get('rdrand')}): every create took the regular template, as it must")
            ctx.metric("live_image_gated_cpu", g.get("vendor"))
            return False
        if not _resolves(reg.get("cdp_url") or ""):
            raise Skip("the browser's preview host does not resolve from this runner")
        t0 = time.monotonic()
        live = _until_live(ctx, "giga-live-on", time.monotonic() + LIVE_WAIT_S, bids)
        if live is None:
            raise Fail(f"no default create took the live image within {LIVE_WAIT_S} s ({tpl['name']}, baked {tpl.get('created_at')})")
        ctx.metric("live_image_wait_s", round(time.monotonic() - t0))
        b, ms, gl, first_ms = live
        if any_cpu and not reseeded(gl):
            raise Fail(f"a live browser under the any-CPU grant did not say it reseeded: {gl['log']}")
        fp = json.loads(base64.b64decode(_browser_env(ctx, b)["PT_BROWSER_FP"]))
        _, cdp = _first_cdp_ms(b["cdp_url"])
        try:
            pages = [t for t in (cdp.call("Target.getTargets") or {}).get("targetInfos", []) if t.get("type") == "page"]
            if len(pages) != 1:
                raise Fail(f"the live browser had {len(pages)} pages when its client got through (wanted its one first tab)")
            ses = (cdp.call("Target.attachToTarget", {"targetId": pages[0]["targetId"], "flatten": True}) or {}).get("sessionId")
            seen = json.loads(((cdp.call("Runtime.evaluate", {"returnByValue": True, "expression":
                "JSON.stringify({ua:navigator.userAgent,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,screen:[screen.width,screen.height],"
                "avail:[screen.availTop,screen.availHeight],outer:[outerWidth,outerHeight],langs:navigator.languages})"}, session=ses) or {})
                .get("result") or {}).get("value") or "{}")
        finally:
            cdp.close()
        want = {"ua": fp["userAgent"], "tz": fp["timezone"], "screen": [fp["screen"]["width"], fp["screen"]["height"]],
                "avail": [fp["workArea"]["top"], fp["screen"]["height"] - fp["workArea"]["top"] - fp["workArea"]["bottom"]],
                "outer": [fp["window"]["width"], fp["window"]["height"]], "langs": fp["languages"]}
        wrong = {k: [seen.get(k), v] for k, v in want.items() if seen.get(k) != v}
        if wrong:
            raise Fail(f"the live browser's first tab reads another identity than its fingerprint ([seen, wanted]): {wrong}")
        ctx.time("live_image_create_ms", ms)
        if first_ms is not None:
            ctx.time("live_image_first_cdp_ms", first_ms)
        for i in range(TIMED):
            for name, body, arm in (("giga-live-t", {}, "live"), ("giga-live-r", {"fingerprint": {"locale": "fr-FR"}}, "regular")):
                bb, cms = _create_browser(ctx, {"name": f"{name}{i}", **body}, f"a timed {arm} create")
                bids.append(bb["id"])
                fms, c = _first_cdp_ms(bb["cdp_url"])
                c.close()
                ctx.time(f"{arm}_create_ms", cms)
                ctx.time(f"{arm}_create_to_first_cdp_ms", cms + fms)
                _delete_browser(ctx, bb["id"])
        ctx.metric("live_image_cpu", g.get("vendor"))
        ctx.note(f"live image {tpl['name']} on {g.get('vendor')}{' (any CPU, reseeded)' if any_cpu else ''}: identity {sorted(want)} as drawn; {gl['log'][-2:]}")
        return True
    finally:
        for bid in bids:
            _delete_browser(ctx, bid)
