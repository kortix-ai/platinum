"""Browsers: the fence around a browser's guest, and what runs in it.

The browser image ships an HTTP API that runs commands as root, a WebDriver server, a metrics
listener and a second DevTools proxy, all listening on every address. The template starts none of
them: only Chromium (its DevTools port on 127.0.0.1) and our CDP proxy on :3000, both as the image's
unprivileged user. This check proves it on a live browser:

- inside the guest: no TCP listener on a non-loopback address but :3000; a connect to the guest's
  own address on each of the image's ports is refused, except :3000;
- through the edge: the browser's own token does not open any other port of its sandbox;
- from a page in the browser itself: neither the CDP proxy nor Chromium's DevTools port lets it in,
  and nothing answers on the image API's port;
- the processes: Chromium and the proxy run as a non-root user, none of the image's own services
  run, and Chromium's HOME is not the image's (whose NSS database trusts a CA shipped with its key).

It also records the guest's memory with the browser idle, and whether the guest lets an
unprivileged user make a user namespace (what Chromium's own sandbox needs).
"""
import base64
import json
import os
import re
import time

from core import Fail, Skip, check, clock
from checks_browsers import _create_watched, _http, _refused, _resolves, browsers_on

# Every port the image's own entrypoint would listen on (API, metrics, WebDriver proxy, WebDriver,
# Chromium's internal DevTools, the DevTools proxy), and ours.
IMAGE_PORTS = (10001, 10002, 9224, 9225, 9223, 9222)
CDP_PORT = 3000
# Processes of the image's own entrypoint, by comm (truncated to 15 characters by the kernel).
IMAGE_SERVICES = ("wrapper", "supervisord", "kernel-images-a", "chromedriver", "Xvfb", "pulseaudio",
                  "dbus-daemon", "envoy", "chromium-launch")

_FENCE_JS = r"""
const net = require('net'), fs = require('fs'), os = require('os'), http = require('http');
const PORTS = __PORTS__, CDP = __CDP__;
const out = { listeners: [], connect: {}, page: null };
// /proc/net/tcp addresses are hex in host (little-endian) byte order: 127.x.x.x ends in 7F.
const lo = (hex, v6) => v6 ? (hex === '00000000000000000000000001000000' || (hex.startsWith('0000000000000000FFFF0000') && /7F$/i.test(hex))) : /7F$/i.test(hex);
for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
  let t = ''; try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
  for (const l of t.split('\n').slice(1)) {
    const p = l.trim().split(/\s+/); if (p[3] !== '0A') continue;
    const [a, port] = p[1].split(':');
    out.listeners.push({ port: parseInt(port, 16), loopback: lo(a, f.endsWith('6')) });
  }
}
const ips = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
out.guest_ips = ips.length;
const tryConnect = (host, port) => new Promise((r) => {
  const s = net.connect(port, host); const t = setTimeout(() => { s.destroy(); r('timeout'); }, 3000);
  s.on('connect', () => { clearTimeout(t); s.destroy(); r('open'); });
  s.on('error', () => { clearTimeout(t); r('refused'); });
});
const attack = (id) => `(async () => {
  const ws = (u) => new Promise((r) => { let w; try { w = new WebSocket(u); } catch (e) { return r('throw'); }
    const t = setTimeout(() => r('timeout'), 4000);
    w.onopen = () => { clearTimeout(t); w.close(); r('open'); }; w.onerror = () => { clearTimeout(t); r('refused'); }; });
  const get = (u) => fetch(u, { mode: 'no-cors' }).then(() => 'answered', () => 'refused');
  return { proxy: await ws('ws://127.0.0.1:${CDP}/'), proxy_guest_ip: ${ips[0] ? `await ws('ws://${ips[0]}:${CDP}/')` : "'none'"},
           chromium: await ws('ws://127.0.0.1:9222${id}'), image_api: await get('http://127.0.0.1:10001/') };
})()`;
async function page() {
  const id = new URL((await (await fetch('http://127.0.0.1:9222/json/version')).json()).webSocketDebuggerUrl).pathname;
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<title>fence</title>'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const w = new WebSocket('ws://127.0.0.1:' + CDP + '/');
  let n = 0; const wait = new Map(); const ev = new Map();
  w.onmessage = (e) => { const m = JSON.parse(e.data); if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } else if (ev.has(m.method)) ev.get(m.method)(m); };
  const call = (method, params = {}, sessionId) => new Promise((ok, no) => { const i = ++n;
    wait.set(i, (m) => m.error ? no(new Error(method + ': ' + m.error.message)) : ok(m.result));
    w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  await new Promise((ok, no) => { w.onopen = ok; w.onerror = () => no(new Error('no CDP connection on port ' + CDP)); });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await call('Target.attachToTarget', { targetId, flatten: true });
  await call('Page.enable', {}, s);
  const loaded = new Promise((ok) => ev.set('Page.loadEventFired', ok));
  await call('Page.navigate', { url: 'http://127.0.0.1:' + srv.address().port + '/' }, s);
  await loaded;
  const r = await call('Runtime.evaluate', { expression: attack(id), awaitPromise: true, returnByValue: true }, s);
  await call('Target.closeTarget', { targetId });
  w.close(); srv.close();
  return r.result && r.result.value;
}
(async () => {
  for (const ip of ips) for (const p of [...PORTS, CDP]) out.connect[ip + ':' + p] = await tryConnect(ip, p);
  try { out.page = await page(); } catch (e) { out.page = { error: String(e.message).slice(0, 160) }; }
  console.log(JSON.stringify(out));
  process.exit(0);
})();
setTimeout(() => { console.log(JSON.stringify({ ...out, error: 'no answer within 50 s' })); process.exit(1); }, 50000);
"""

# Per process: comm, uid, and for Chromium's browser process its HOME. The exec's own shell is "sh".
_PROCS = ("for d in /proc/[0-9]*; do c=$(cat $d/comm 2>/dev/null) || continue; "
          "u=$(awk '/^Uid:/{print $2}' $d/status 2>/dev/null); echo \"proc $c $u\"; "
          "if [ \"$c\" = chromium ] && ! tr '\\0' ' ' <$d/cmdline | grep -q -- '--[t]ype='; then "
          "echo \"home $(tr '\\0' '\\n' <$d/environ | sed -n 's/^HOME=//p')\"; fi; done; "
          "echo \"mem $(awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{print int((t-a)/1024)}' /proc/meminfo)\"; "
          "setpriv --reuid=kernel --regid=kernel --init-groups -- unshare -U true 2>/dev/null; echo \"userns $?\"; "
          # The image's TLS proxy CA, whose key ships in the image: certificates in the system bundle
          # issued by it, its files, and NSS databases holding it.
          "echo \"ca $(openssl storeutl -noout -text -certs /etc/ssl/certs/ca-certificates.crt 2>/dev/null "
          "| grep -c 'Issuer: C *= *US, ST *= *CA, O *= *Kernel, CN *= *localhost') "
          "$(ls -d /usr/local/share/ca-certificates/kernel-envoy-proxy.crt /etc/ssl/certs/kernel-envoy-proxy.pem "
          "/etc/envoy/certs /root/.pki/nssdb /home/kernel/.pki/nssdb /var/lib/platinum-browser/.pki/nssdb/cert9.db 2>/dev/null | wc -l)\"; true")


def fence_verdict(r, procs):
    """None when the guest is fenced as it must be; else what is open. r is _FENCE_JS's output,
    procs the parsed _PROCS lines."""
    exposed = sorted({x["port"] for x in r.get("listeners", []) if not x.get("loopback")})
    if exposed != [CDP_PORT]:
        return f"TCP listeners on a non-loopback address: {exposed}, want only [{CDP_PORT}]"
    if not r.get("connect"):
        return "no guest address was tried"
    for k, v in sorted(r["connect"].items()):
        want = "open" if k.endswith(f":{CDP_PORT}") else "refused"
        if v != want:
            return f"connect to the guest's own address {k.split(':')[1]} -> {v}, want {want}"
    page = r.get("page") or {}
    if "error" in page:
        return f"the in-browser probe did not run: {page['error']}"
    for k in ("proxy", "proxy_guest_ip", "chromium"):
        if page.get(k) == "open":
            return f"a page in the browser opened a CDP socket ({k})"
    if page.get("image_api") != "refused":
        return f"a page in the browser got an answer on the image API's port: {page.get('image_api')}"
    running = sorted({c for c, _ in procs["proc"] if c in IMAGE_SERVICES})
    if running:
        return f"the image's own services run: {running}"
    if any(c == "chromium" and uid == "0" for c, uid in procs["proc"]):
        return "Chromium runs as root"
    if not any(c == "chromium" for c, _ in procs["proc"]):
        return "no Chromium process"
    if procs["home"] != ["/var/lib/platinum-browser"]:
        return f"Chromium's HOME is {procs['home']}, want /var/lib/platinum-browser"
    if procs["ca"] != (0, 0):
        return f"the image's TLS proxy CA is still trusted in the guest (bundle certs, files/NSS dbs): {procs['ca']}"
    return None


def parse_procs(out):
    got = {"proc": [], "home": [], "mem": None, "userns": None, "ca": None}
    for line in out.splitlines():
        p = line.split(" ", 1)
        if len(p) != 2:
            continue
        if p[0] == "proc":
            parts = p[1].rsplit(" ", 1)
            if len(parts) == 2:
                got["proc"].append((parts[0], parts[1]))
        elif p[0] == "home":
            got["home"].append(p[1].strip())
        elif p[0] in ("mem", "userns") and re.fullmatch(r"\d+", p[1].strip()):
            got[p[0]] = int(p[1])
        elif p[0] == "ca" and re.fullmatch(r"\d+ \d+", p[1].strip()):
            got["ca"] = tuple(int(x) for x in p[1].split())
    return got


def _fence_cmd():
    js = _FENCE_JS.replace("__PORTS__", json.dumps(list(IMAGE_PORTS))).replace("__CDP__", str(CDP_PORT))
    return f"node -e \"eval(Buffer.from('{base64.b64encode(js.encode()).decode()}','base64').toString())\""


def _other_port(url, port):
    """The same preview URL (token and all) for another port of the same sandbox."""
    return re.sub(r"^(wss?://)\d+-", lambda m: f"{m.group(1)}{port}-", url, count=1)


@check("browsers.fence", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fence(ctx):
    """Nothing of the browser's guest but its CDP port is reachable: not from the guest's network,
    not through the edge with the browser's own token, not from a page in the browser."""
    with browsers_on(ctx):
        _fence(ctx)


def _fence(ctx):
    t0 = clock()
    bid, sid, url = _create_watched(ctx)
    try:
        # Memory with the browser idle: read once it has been up 20 s.
        time.sleep(max(0.0, 20 - (clock() - t0)))
        procs = parse_procs(ctx.exec(sid, _PROCS, check_rc=False, timeout_ms=20000)[0])
        out, rc, _ = ctx.exec(sid, _fence_cmd(), timeout_ms=60000, check_rc=False)
        try:
            r = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"the in-guest fence probe gave no answer (exit {rc}): {out[:160]!r}")
        if r.get("error"):
            raise Fail(f"the in-guest fence probe: {r['error']}")
        ctx.metric("listeners_non_loopback", sorted({x["port"] for x in r["listeners"] if not x["loopback"]}))
        ctx.metric("page_probe", r.get("page"))
        ctx.metric("guest_processes", sorted({c for c, _ in procs["proc"]}))
        if procs["mem"] is not None:
            ctx.metric("guest_mem_used_idle_mib", procs["mem"])
        ctx.metric("unprivileged_userns", procs["userns"] == 0)
        verdict = fence_verdict(r, procs)
        if verdict:
            raise Fail(verdict)
        if _resolves(url):
            for port in IMAGE_PORTS:
                other = _other_port(url, port)
                if not _refused(other):
                    raise Fail(f"the browser's token opened a CDP socket on port {port} through the edge")
                code = _http(other.replace("wss://", "https://", 1).replace("ws://", "http://", 1), timeout=20)
                if 200 <= code < 300:
                    raise Fail(f"the browser's token got {code} from port {port} through the edge")
            ctx.metric("edge_checked", True)
        else:
            ctx.metric("edge_checked", False)
            raise Skip("the in-guest fence held, but the preview host does not resolve from this runner: "
                       "the edge side (other ports with the browser's token) was not checked")
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
