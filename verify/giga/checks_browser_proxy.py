"""Browsers behind a proxy: a create with `proxy` starts Chromium on it, presents the exit country, and
never shows the credentials.

browsers.proxy runs its own upstream: a helper sandbox serves an HTTP CONNECT proxy that wants a
username and a password, exposed as a raw TCP port. A browser created with that proxy and country DE
must read back the server and the geo but no credential (create, get, list), send its page loads
through the helper (the helper's log names the CONNECT), run in Europe/Berlin with de-DE, and gather
no WebRTC candidate at all. The same proxy with a wrong password fails the create with
proxy_auth_failed. A malformed proxy is a 400 before any sandbox exists. A managed proxy either
starts (the target has a residential provider and the org may use it) or is refused with the
residential proxy's own code.
"""
import base64
import json
import os
import time

import gutil as g
from core import Fail, check, request_pause
from checks_browsers import browsers_on, failure_metric, _chromium_pid_cmd

# The helper's proxy: CONNECT only (Chromium tunnels every https request), Basic auth, one line per
# tunnel in /tmp/px.log. Python's standard library only.
_UPSTREAM_PY = r'''
import base64, socket, sys, threading
want = "Basic " + base64.b64encode(sys.argv[2].encode()).decode()
log = open("/tmp/px.log", "a", buffering=1)
def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d: break
            b.sendall(d)
    except OSError: pass
    finally:
        for s in (a, b):
            try: s.shutdown(socket.SHUT_RDWR)
            except OSError: pass
def serve(c):
    try:
        head = b""
        while b"\r\n\r\n" not in head:
            d = c.recv(4096)
            if not d: return c.close()
            head += d
        hdr, rest = head.split(b"\r\n\r\n", 1)
        lines = hdr.decode("latin1").split("\r\n")
        method, target = lines[0].split(" ")[:2]
        auth = next((l.split(":", 1)[1].strip() for l in lines[1:] if l.lower().startswith("proxy-authorization:")), "")
        if auth != want:
            log.write("407 " + target + "\n"); c.sendall(b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n"); return c.close()
        if method != "CONNECT":
            c.sendall(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n"); return c.close()
        host, port = target.rsplit(":", 1)
        u = socket.create_connection((host, int(port)), timeout=15)
        log.write("CONNECT " + target + "\n")
        c.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        if rest: u.sendall(rest)
        threading.Thread(target=pipe, args=(u, c), daemon=True).start()
        pipe(c, u)
    except Exception as e:
        log.write("error " + type(e).__name__ + "\n")
        try: c.close()
        except OSError: pass
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("0.0.0.0", int(sys.argv[1]))); s.listen(64)
while True:
    c, _ = s.accept(); threading.Thread(target=serve, args=(c,), daemon=True).start()
'''

# In the browser's guest: drive its Chromium (127.0.0.1:9222) to an https page and read what a page
# sees: the timezone, the languages, and every WebRTC candidate a STUN server would draw out.
_MEASURE_JS = r'''
(async () => {
  const tabs = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await send('Page.navigate', { url: 'https://api.ipify.org/?format=json' });
  await new Promise((r) => setTimeout(r, 4000));
  const out = { page: await ev('document.body && document.body.innerText') };
  Object.assign(out, await ev(`(async () => ({
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language,
    intl: Intl.DateTimeFormat().resolvedOptions().locale,
    webrtc: await new Promise((res) => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      const c = []; pc.createDataChannel('x');
      pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) c.push(e.candidate.candidate.split(' ').slice(4, 8).join(' ')); };
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') res(c); };
      pc.createOffer().then((o) => pc.setLocalDescription(o)); setTimeout(() => res(c), 8000);
    }),
  }))()`));
  console.log(JSON.stringify(out)); process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
'''

PROXY_PORT = 7130


def _put(path, src):
    """A shell step that writes `src` to `path` in the guest."""
    return f"echo {base64.b64encode(src.encode()).decode()} | base64 -d > {path}"


# A create whose in-guest check could not resolve the exposure's name for the moment (EAI_AGAIN: the
# guest's resolver had no answer) is asked once more, and noted. Release gates 8a5a7d584 (12-17, the wrong
# password create) and c0079be91 (12-18, the good one) each failed on that one lookup alone, the same
# create passing on every other gate; any other answer, or a second EAI_AGAIN, is judged as before.
DNS_AGAIN_WAIT_S = 5


DNS_AGAIN_ERROR = "cannot reach the proxy (EAI_AGAIN)"  # the forwarder's dial() (proxyGuest.ts)


def dns_again(code, body):
    """True when a create failed only because the guest's lookup of the proxy's name had no answer yet."""
    return (code == 500 and isinstance(body, dict) and body.get("code") == "proxy_unreachable"
            and DNS_AGAIN_ERROR in str(body.get("error") or ""))


def _create_once_more_on_dns_again(ctx, body):
    """POST /v1/browsers, asked once more after DNS_AGAIN_WAIT_S when the first answer is dns_again."""
    code, b, ms = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
    if dns_again(code, b):
        ctx.note(f"{body.get('name')}: the guest's lookup of the proxy's name answered EAI_AGAIN; asked once more "
                 f"after {DNS_AGAIN_WAIT_S} s")
        ctx.metric("proxy_dns_again", body.get("name"))
        request_pause(ctx, DNS_AGAIN_WAIT_S)
        code, b, ms = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
    return code, b, ms


def _no_secret(where, body, secret):
    if secret in json.dumps(body):
        raise Fail(f"{where} carries the proxy password")


# Where the supervisor reads a launch file and logs a Chromium exit (apps/api/src/browsers/image.ts
# LAUNCH_DIR, APP_LOG): a quick managed browser has neither, its switches came with the create's env,
# unless the exit's zone redrew its identity (proxy.ts LAUNCH_FP_FILE, the redrawn fingerprint).
LAUNCH_FLAGS_FILE = "/var/lib/pt-browser-launch/flags"
LAUNCH_FP_FILE = "/var/lib/pt-browser-launch/fp"
APP_LOG = "/var/log/pt-app.log"
MANAGED_SWITCHES = ("--webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic")


@check("browsers.proxy", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_proxy(ctx):
    """A browser on its own proxy: geo of the exit country, no WebRTC around it, no credential in any read."""
    with browsers_on(ctx), failure_metric(ctx):
        _proxy(ctx)


def _proxy(ctx):
    secret = "giga-" + os.urandom(9).hex()

    # Refused before anything is made, and never echoed.
    for bad in ({"server": "ftp://p.example:21", "username": "u", "password": secret},
                {"server": f"http://u:{secret}@p.example:8080", "username": "u", "password": secret},
                {"type": "managed", "country": "USA"}):
        code, b, _ = ctx.req("POST", "/v1/browsers", {"proxy": bad}, timeout=60)
        if code != 400:
            raise Fail(f"malformed proxy {list(bad)} -> {code}: {str(b)[:160]}")
        _no_secret("a 400", b, secret)

    # The upstream: a helper sandbox's CONNECT proxy on a raw TCP exposure.
    helper, _ = ctx.create(template=ctx.t.meta.get("net_template") or ctx.t.template)
    # setsid: the proxy outlives the exec session that starts it. Then wait until it listens, so a
    # create below never reaches an exposure with nothing behind it.
    ctx.exec(helper, f"{_put('/tmp/px.py', _UPSTREAM_PY)} && "
                     f"setsid python3 /tmp/px.py {PROXY_PORT} alice:{secret} </dev/null >/tmp/px.out 2>&1 &\n"
                     + g.sh_wait_port(PROXY_PORT), timeout_ms=20000)
    up, _, _ = ctx.exec(helper, "python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(1); "
                        f"sys.exit(s.connect_ex((\"127.0.0.1\",{PROXY_PORT})))' && echo up || (echo down; tail -c 400 /tmp/px.out)",
                        timeout_ms=10000, check_rc=False)
    if "up" not in str(up).split():
        raise Fail(f"the helper's proxy is not listening on {PROXY_PORT}: {str(up)[:300]}")
    code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{helper}/expose", {"port": PROXY_PORT, "protocol": "tcp"})
    if code != 200 or not ex.get("host") or not ex.get("public_port"):
        raise Fail(f"expose tcp {PROXY_PORT} -> {code}: {str(ex)[:200]}")
    server = f"http://{ex['host']}:{ex['public_port']}"

    bid = None
    try:
        # A wrong password fails the create with its own code and leaves nothing running.
        code, b, _ = _create_once_more_on_dns_again(
            ctx, {"name": "giga-proxy-bad", "proxy": {"server": server, "username": "alice", "password": secret + "x"}})
        if code != 400 or b.get("code") != "proxy_auth_failed":
            raise Fail(f"wrong proxy password -> {code}: {str(b)[:200]}")
        _no_secret("the proxy_auth_failed answer", b, secret)

        ctx.reserve()
        code, made, ms = _create_once_more_on_dns_again(
            ctx, {"name": "giga-proxy", "proxy": {"server": server, "username": "alice", "password": secret, "country": "DE"}})
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running":
            raise Fail(f"create with proxy -> {code}: {str(made)[:200]}")
        ctx.time("browser_create_with_proxy", ms)
        bid, sid = made["id"], made.get("sandbox_id")
        if sid:
            ctx.adopt(sid)
        want = {"type": "custom", "server": server, "authenticated": True, "country": "DE",
                "timezone": "Europe/Berlin", "locale": "de-DE"}
        got = {k: (made.get("proxy") or {}).get(k) for k in want}
        if got != want:
            raise Fail(f"proxy as created reads {got}, wanted {want}")
        if not (made.get("proxy") or {}).get("exit_ip"):
            raise Fail("the check through the proxy saw no exit IP")
        ctx.metric("proxy_exit_ip_seen", True)
        _no_secret("the create answer", made, secret)
        code, one, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        _no_secret("GET /v1/browsers/{id}", one, secret)
        if (one.get("proxy") or {}).get("server") != server:
            raise Fail(f"get reads proxy {one.get('proxy')}")
        code, rows, _ = ctx.req("GET", "/v1/browsers?limit=200")
        _no_secret("GET /v1/browsers", rows, secret)

        out, _, _ = ctx.exec(sid, f"{_put('/tmp/pt-measure.js', _MEASURE_JS)} && node /tmp/pt-measure.js", timeout_ms=60000, check_rc=False)
        try:
            seen = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"the in-guest measurement printed {out[-200:]!r}")
        ctx.metric("proxy_page_view", {k: seen.get(k) for k in ("tz", "language", "intl", "webrtc")})
        if seen.get("error"):
            raise Fail(f"the in-guest measurement: {seen['error']}")
        if '"ip"' not in str(seen.get("page")):
            raise Fail(f"the page through the proxy did not load: {str(seen.get('page'))[:120]!r}")
        if (seen.get("tz"), seen.get("language")) != ("Europe/Berlin", "de-DE"):
            raise Fail(f"the page sees tz={seen.get('tz')!r} language={seen.get('language')!r}, wanted Europe/Berlin de-DE")
        if seen.get("webrtc"):
            raise Fail(f"WebRTC gathered candidates around the proxy: {seen['webrtc'][:4]}")
        log, _, _ = ctx.exec(helper, "cat /tmp/px.log", timeout_ms=15000, check_rc=False)
        if "CONNECT api.ipify.org:443" not in log:
            raise Fail(f"the page load did not go through the proxy; its log: {log[-300:]!r}")
    finally:
        if bid:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

    # Managed: the residential proxy's own answer, whichever this target gives.
    code, b, ms = ctx.req("POST", "/v1/browsers", {"name": "giga-proxy-managed", "proxy": {"type": "managed", "country": "US"}},
                          timeout=240, retry_503=False)
    if code == 201:
        try:
            p = b.get("proxy") or {}
            if (p.get("type"), p.get("country"), p.get("server")) != ("managed", "US", None):
                raise Fail(f"managed proxy reads {p}")
            ctx.metric("managed_proxy", {k: p.get(k) for k in ("exit_ip", "timezone", "locale")})
            ctx.time("managed_proxy_create", ms)
            # Chromium carries the proxy's switches from its first start: they ride on the create's
            # env (image.ts LAUNCH_FLAGS_ENV), with no launch file and no restart, unless the exit's
            # zone redrew the identity (service.ts follow): then one restart, into the answer's zone.
            sid = b["sandbox_id"]
            out, end = "", time.monotonic() + 10
            while not out and time.monotonic() < end:
                pid = (ctx.exec(sid, _chromium_pid_cmd(), check_rc=False)[0].split() or [""])[0]
                if pid.isdigit():
                    out = ctx.exec(sid, f"tr '\\0' ' ' </proc/{pid}/cmdline", check_rc=False)[0]
                if not out:
                    time.sleep(0.5)
            if not out:
                raise Fail("a managed browser's main Chromium was not found within 10 s")
            for sw in MANAGED_SWITCHES:
                if sw not in out:
                    raise Fail(f"a managed browser's Chromium runs without {sw}: {out[:200]!r}")
            seen = ctx.exec(sid, f"test -e {LAUNCH_FLAGS_FILE} && echo file; test -f {APP_LOG} || echo nolog; "
                                 f"grep -c 'Chromium exited' {APP_LOG} 2>/dev/null; true", check_rc=False)[0].split()
            if "nolog" in seen:
                raise Fail(f"a managed browser has no {APP_LOG}: whether Chromium restarted cannot be read")
            redrawn = None
            if "file" in seen:
                fp = ctx.exec(sid, f"cat {LAUNCH_FP_FILE} 2>/dev/null; true", check_rc=False)[0].strip()
                try:
                    redrawn = json.loads(base64.b64decode(fp)).get("timezone") if fp else None
                except ValueError:
                    redrawn = None
                if not redrawn:
                    raise Fail(f"a managed browser has a launch file ({LAUNCH_FLAGS_FILE}) and no redrawn identity: its switches did not come with the create's env")
                if redrawn != p.get("timezone"):
                    raise Fail(f"a managed browser was relaunched in {redrawn}, but its answer says {p.get('timezone')}")
                ctx.metric("managed_proxy_redrawn_zone", redrawn)
            if seen and seen[-1].isdigit() and int(seen[-1]) > (1 if redrawn else 0):
                raise Fail(f"a managed browser's Chromium was restarted ({seen[-1]} exit lines in {APP_LOG})")
            # Chromium resolves over HTTPS through the exit (image.ts DOH_POLICY): the managed policy
            # is in place, and the running Chromium started after it was written (it reads policy at
            # start only). A port other than 80/443 leaves nothing from a host that enforces webOnly
            # (host-agent netPolicyV 5); an older host still lets it out, so that is a metric.
            out, _, _ = ctx.exec(sid, "f=/etc/opt/chrome_for_testing/policies/managed/pt-doh.json; cat $f; echo; "
                                      "p=$(for d in /proc/[0-9]*; do [ \"$(cat $d/comm 2>/dev/null)\" = chromium ] && "
                                      "! tr '\\0' ' ' <$d/cmdline | grep -q -- --type= && echo ${d#/proc/} && break; done); "
                                      "echo policy_mtime=$(stat -c %Y $f) chromium_start=$(( $(date +%s) - $(ps -o etimes= -p $p) ))",
                                 timeout_ms=30000, check_rc=False)
            lines = out.strip().splitlines()
            try:
                pol = json.loads(lines[0])
            except (ValueError, IndexError):
                raise Fail(f"no DNS-over-HTTPS policy in the managed browser's guest: {out[:200]!r}")
            if pol != {"DnsOverHttpsMode": "secure", "DnsOverHttpsTemplates": "https://chrome.cloudflare-dns.com/dns-query https://dns.google/dns-query{?dns}"}:
                raise Fail(f"DNS-over-HTTPS policy reads {pol}")
            marks = dict(kv.split("=", 1) for kv in (lines[-1].split() if lines else []) if "=" in kv)
            try:
                if int(marks["chromium_start"]) + 1 < int(marks["policy_mtime"]):
                    raise Fail(f"Chromium started before its DNS-over-HTTPS policy was written: {marks}")
            except (KeyError, ValueError):
                raise Fail(f"could not read Chromium's start against the policy: {out[-200:]!r}")
            port, _, _ = ctx.exec(sid, "curl -s -m 8 -o /dev/null -w '%{http_code}' http://portquiz.net:8080/ || true",
                                  timeout_ms=30000, check_rc=False)
            ctx.metric("managed_proxy_port_8080", "blocked" if port.strip() in ("", "000") else f"open ({port.strip()})")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
    elif (code, b.get("code")) in ((400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
        ctx.note(f"managed proxy refused here as documented: {code} {b.get('code')}")
        ctx.metric("managed_proxy", b.get("code"))
    else:
        raise Fail(f"managed proxy -> {code}: {str(b)[:200]}")
