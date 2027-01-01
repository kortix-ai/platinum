"""Network, ports and the edge, in depth (docs/networking.md, docs/sandboxes.md#auto-resume).

Every expose / unexpose / revoke path and its error contract; what a client of a
preview URL feels (first byte, keep-alive, 100 MiB bodies both ways, chunked
uploads, SSE, WebSocket, many concurrent requests); TCP exposures through the
region address and the direct host path; preview tokens (query, header, tamper,
wrong port, expiry, revoke, unexpose-kills-forever); auto-resume through the edge
and the token-before-wake rule; the egress policy on all three surfaces (native
/network and /egress-policy, Daytona network-settings, E2B network) enforced
inside the guest, not just stored; host-wide metadata blocking; IPv6 under
lockdown; and neighbour isolation by IP.

The guest side is two stdlib Python scripts (pt-base ships python3 and no curl):
giga_srv.py serves HTTP/SSE/WebSocket/upload-hash or a TCP echo, giga_probe.py
answers "can this sandbox reach X" with TLS handshakes and HTTP status codes,
because a blocked TCP connect can still look open (the egress proxy accepts
before it reads the destination).
"""
from __future__ import annotations

import base64
import concurrent.futures as cf
import hashlib
import http.client
import json
import os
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
from core import Fail, Skip, check, clock

SRV = r'''
import base64, hashlib, http.server, json, socket, socketserver, struct, sys, threading, time
MODE, PORT = sys.argv[1], int(sys.argv[2])
MARK = (sys.argv[3] if len(sys.argv) > 3 else "giga").encode()
PATTERN = bytes(range(256)) * 4096

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def _send(self, code, body, ctype="text/plain"):
        self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        p, _, qs = self.path.partition("?")
        a = dict(kv.split("=", 1) for kv in qs.split("&") if "=" in kv)
        if p == "/hello": return self._send(200, MARK)
        if p == "/continuity/hello":
            challenge = self.headers.get("X-Giga-Preview-Challenge", "").encode()
            return self._send(200, b"giga-preview:" + MARK + b":" + challenge)
        if p == "/headers":
            return self._send(200, json.dumps({"headers": dict(self.headers.items()), "path": self.path}).encode(), "application/json")
        if p == "/sleep": time.sleep(float(a.get("s", "1"))); return self._send(200, b"slept")
        if p == "/big":
            n = int(a.get("n", "0"))
            self.send_response(200); self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(n)); self.end_headers()
            while n > 0:
                k = min(n, len(PATTERN)); self.wfile.write(PATTERN[:k]); n -= k
            return
        if p == "/sse":
            n, gap = int(a.get("n", "5")), float(a.get("gap", "1"))
            self.send_response(200); self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache"); self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
            for i in range(n):
                ev = ("id: %d\ndata: {\"i\": %d}\n\n" % (i, i)).encode()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(ev), ev)); self.wfile.flush()
                if i < n - 1: time.sleep(gap)
            self.wfile.write(b"0\r\n\r\n"); self.wfile.flush(); return
        if p == "/ws": return self._ws()
        if p == "/ws-proto": return self._ws(pick_last=True)
        if p == "/ws-stream": return self._ws_stream(int(a.get("n", "256")), int(a.get("size", "65536")))
        if p == "/continuity/ws": return self._ws(identity=True)
        return self._send(404, b"no such path")
    def do_POST(self):
        h, n = hashlib.sha256(), 0
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            while True:
                size = int(self.rfile.readline().strip().split(b";")[0], 16)
                if size == 0:
                    while self.rfile.readline().strip(): pass
                    break
                left = size
                while left:
                    b = self.rfile.read(min(left, 1 << 20))
                    if not b: break
                    h.update(b); n += len(b); left -= len(b)
                self.rfile.readline()
        else:
            left = int(self.headers.get("Content-Length") or 0)
            while left:
                b = self.rfile.read(min(left, 1 << 20))
                if not b: break
                h.update(b); n += len(b); left -= len(b)
        self._send(200, json.dumps({"n": n, "sha256": h.hexdigest()}).encode(), "application/json")
    def _ws_accept(self, pick_last=False):
        key = self.headers.get("Sec-WebSocket-Key", "")
        if "websocket" not in (self.headers.get("Upgrade") or "").lower() or not key:
            self._send(400, b"not a websocket upgrade")
            return False
        acc = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101); self.send_header("Upgrade", "websocket"); self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", acc)
        offered = [x.strip() for x in (self.headers.get("Sec-WebSocket-Protocol") or "").split(",") if x.strip()]
        if pick_last and offered:
            # A server that speaks only the client's LAST choice (graphql-ws, not graphql-transport-ws).
            self.send_header("Sec-WebSocket-Protocol", offered[-1])
        self.end_headers(); self.wfile.flush()
        return True
    def _ws_stream(self, n, size):
        # n binary messages of `size` bytes, as fast as the socket takes them: the first 4 bytes are the
        # index, the rest PATTERN rotated by it, so a missing, repeated or corrupted message is visible. Then "done".
        if not self._ws_accept(): return
        w = self.wfile
        for i in range(n):
            body = struct.pack(">I", i) + (PATTERN[i % 256:] + PATTERN)[:size - 4]
            hdr = bytes([0x82]) + (bytes([126]) + struct.pack(">H", size) if size < 65536 else bytes([127]) + struct.pack(">Q", size))
            w.write(hdr + body)
        w.write(b"\x81\x04done"); w.flush()
        try:
            while self.rfile.read(1): pass
        except OSError:
            pass
        self.close_connection = True
    def _ws(self, identity=False, pick_last=False):
        if not self._ws_accept(pick_last): return
        r, w = self.rfile, self.wfile
        while True:
            hd = r.read(2)
            if len(hd) < 2: break
            op, ln = hd[0] & 15, hd[1] & 127
            if ln == 126: ln = struct.unpack(">H", r.read(2))[0]
            elif ln == 127: ln = struct.unpack(">Q", r.read(8))[0]
            m = r.read(4) if hd[1] & 128 else None
            data = r.read(ln)
            if m and ln:
                data = (int.from_bytes(data, "big") ^ int.from_bytes((m * (ln // 4 + 1))[:ln], "big")).to_bytes(ln, "big")
            if op == 8:
                w.write(b"\x88\x00"); w.flush(); break
            op = 10 if op == 9 else op
            if identity and op in (1, 2):
                data = b"giga-preview:" + MARK + b":" + data
                ln = len(data)
            hdr = bytes([0x80 | op])
            if ln < 126: hdr += bytes([ln])
            elif ln < 65536: hdr += bytes([126]) + struct.pack(">H", ln)
            else: hdr += bytes([127]) + struct.pack(">Q", ln)
            w.write(hdr + data); w.flush()
        self.close_connection = True

class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 256

def echo(c):
    try:
        while True:
            b = c.recv(65536)
            if not b: break
            c.sendall(b)
    except OSError: pass
    finally: c.close()

if MODE == "tcp":
    ls = socket.socket(); ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ls.bind(("0.0.0.0", PORT)); ls.listen(256)
    while True:
        c, _ = ls.accept(); threading.Thread(target=echo, args=(c,), daemon=True).start()
else:
    S(("0.0.0.0", PORT), H).serve_forever()
'''

PROBE = r'''
import json, socket, ssl, sys, threading, urllib.error, urllib.request

def isip(h):
    for f in (socket.AF_INET, socket.AF_INET6):
        try: socket.inet_pton(f, h); return True
        except OSError: pass
    return False

def conn(h, p, t):
    if isip(h):
        s = socket.socket(socket.AF_INET6 if ":" in h else socket.AF_INET); s.settimeout(t); s.connect((h, p)); return s
    return socket.create_connection((h, p), t)

def tcp(h, p, t=4.0):
    try: conn(h, int(p), t).close(); return {"r": "open"}
    except socket.timeout: return {"r": "timeout"}
    except OSError as e: return {"r": "err", "errno": e.errno, "e": str(e)[:80]}

def tls(h, p=443, sni=None, t=3.0):
    c = ssl.create_default_context(); c.check_hostname = False; c.verify_mode = ssl.CERT_NONE
    try: s = conn(h, int(p), t)
    except socket.timeout: return {"r": "timeout"}
    except OSError as e: return {"r": "err", "errno": e.errno, "e": str(e)[:80]}
    try:
        ss = c.wrap_socket(s, server_hostname=sni or (None if isip(h) else h)); v = ss.version(); ss.close()
        return {"r": "ok", "v": v}
    except socket.timeout: return {"r": "tls_timeout"}
    except (ssl.SSLError, OSError) as e: return {"r": "tls_fail", "e": str(e)[:80]}
    finally: s.close()

def http(url, headers=None, t=8.0, verify=True):
    ctx = None
    if url.startswith("https") and not verify:
        ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(url, headers={"User-Agent": "giga-probe/1", **(headers or {})})
    try:
        r = urllib.request.urlopen(req, timeout=t, context=ctx)
        return {"status": r.status, "egress": r.headers.get("X-Platinum-Egress"), "body": r.read(4000).decode("utf-8", "replace")}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "egress": e.headers.get("X-Platinum-Egress"), "body": e.read(400).decode("utf-8", "replace")}
    except Exception as e:
        return {"status": 0, "e": str(e)[:120]}

def dns(name):
    try: return {"addrs": sorted({a[4][0] for a in socket.getaddrinfo(name, 443)})}
    except OSError as e: return {"err": str(e)[:80]}

def net():
    out = {"v4": None, "v6_global": [], "v6_route": None, "gw": None}
    for fam, dst, key in ((socket.AF_INET, "1.1.1.1", "v4"), (socket.AF_INET6, "2606:4700:4700::1111", "v6_route")):
        try:
            s = socket.socket(fam, socket.SOCK_DGRAM); s.connect((dst, 53)); out[key] = s.getsockname()[0]; s.close()
        except OSError as e: out[key] = None if key == "v4" else "none:%s" % e.errno
    try:
        for ln in open("/proc/net/if_inet6"):
            f = ln.split()
            if f[3] == "00": out["v6_global"].append(f[0])
    except OSError: pass
    try:
        for ln in open("/proc/net/route").read().splitlines()[1:]:
            f = ln.split()
            if f[1] == "00000000": out["gw"] = socket.inet_ntoa(bytes.fromhex(f[2])[::-1])
    except OSError: pass
    return out

def https_at(ip, name, t=8.0):
    c = ssl.create_default_context(); c.check_hostname = False; c.verify_mode = ssl.CERT_NONE
    try:
        s = c.wrap_socket(conn(ip, 443, t), server_hostname=name)
        s.sendall(("GET / HTTP/1.1\r\nHost: %s\r\nUser-Agent: giga-probe/1\r\nConnection: close\r\n\r\n" % name).encode())
        buf = b""
        while len(buf) < 16000:
            b = s.recv(4096)
            if not b: break
            buf += b
        s.close()
        return {"r": "ok", "body": buf.decode("utf-8", "replace")[:16000]}
    except Exception as e:
        return {"r": "fail", "e": str(e)[:120]}

F = {"tcp": tcp, "tls": tls, "http": http, "dns": dns, "net": net, "https_at": https_at}
items = json.loads(sys.argv[1])
res = [None] * len(items)
def run(i):
    try: res[i] = F[items[i][0]](*items[i][1:])
    except Exception as e: res[i] = {"r": "probe_error", "e": str(e)[:120]}
ts = [threading.Thread(target=run, args=(i,)) for i in range(len(items))]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(res))
'''

PATTERN = bytes(range(256)) * 4096
MiB = 1 << 20


# ---------------------------------------------------------------- guest side

def _install(ctx, sid):
    done = ctx.__dict__.setdefault("_net_installed", set())
    if sid in done:
        return
    g.need(ctx, sid, "python3")
    g.put_file(ctx, sid, "/root/giga_srv.py", SRV.encode())
    g.put_file(ctx, sid, "/root/giga_probe.py", PROBE.encode())
    done.add(sid)


def _probe(ctx, sid, items, timeout_ms=60000):
    _install(ctx, sid)
    out, _, _ = ctx.exec(sid, "python3 /root/giga_probe.py " + shlex.quote(json.dumps(items)), timeout_ms=timeout_ms, check_rc=False)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"guest probe printed {out[-200:]!r}")


def _serve(ctx, sid, port, mark="giga", mode="http"):
    _install(ctx, sid)
    ctx.exec(sid, f"setsid python3 /root/giga_srv.py {mode} {port} {shlex.quote(mark)} </dev/null >/tmp/giga-srv-{port}.log 2>&1 & sleep 0.3; echo ok",
             check_rc=False)
    g.until(lambda: _probe(ctx, sid, [["tcp", "127.0.0.1", port, 2]])[0].get("r") == "open", 20, 0.5, f"guest {mode} server on {port}")


def _reach(r):
    """A destination is reachable when a TLS handshake completes (a blocked TCP connect can look open)."""
    return isinstance(r, dict) and r.get("r") == "ok"


def _until_reach(ctx, sid, items, want, timeout=20, what="policy"):
    """Poll the guest until every probe's reachability equals want[i]; returns ms taken."""
    t0 = clock()
    last, n = None, 0

    def ok():
        nonlocal last, n
        n += 1
        last = _probe(ctx, sid, items)
        return all(_reach(r) == w for r, w in zip(last, want))
    try:
        g.until(ok, timeout, 1.0, what)
    except Fail:
        raise Fail(f"{what}: wanted reachable={want} for {[i[1] for i in items]}, got {[r.get('r') if isinstance(r, dict) else r for r in last]}")
    ctx.metrics.setdefault("probes_until_enforced", {})[what[:40]] = n
    return (clock() - t0) * 1000


# ---------------------------------------------------------------- API side

def _tpl(ctx):
    """meta.net_template names a template whose guest has working networking and python3; the
    target's own template is checked for that separately (network.target_template_guest_network)."""
    return ctx.t.meta.get("net_template") or ctx.t.template


def _new(ctx):
    return ctx.create(template=_tpl(ctx))


def _expose(ctx, sid, port, **kw):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, **kw})
    if code != 200 or not isinstance(b, dict) or not b.get("url"):
        raise Fail(f"expose {port} {kw} -> HTTP {code}: {str(b)[:200]}")
    ctx.time("expose_api", ms)
    return b


def _create_raw(ctx, **extra):
    """POST /v1/sandboxes and return the whole body (ctx.create keeps only the id)."""
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip(f"budget: {ctx.t.budget_sandboxes} sandboxes per run on {ctx.t.name}")
    cpu, ram, disk = ctx.t.shape
    body = {"template": _tpl(ctx), "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "wait": True,
            "metadata": {"giga_run": ctx.run_id}, **extra}
    code, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
    if isinstance(b, dict) and b.get("id"):
        ctx.created += 1
        ctx.sandboxes.append(b["id"])
    return code, b, ms


def _token(url):
    return urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("t", [""])[0]


def _bare(url):
    return url.split("?", 1)[0]


def _need_edge(url):
    if not g.resolvable(url):
        raise Skip(f"preview host of {url.split('/')[2][:60]} does not resolve from this runner")


# ---------------------------------------------------------------- edge client side

def _edge(url, method="GET", data=None, headers=None, timeout=30):
    """(status, lower-cased headers, body) of an unauthenticated request to a preview URL."""
    req = urllib.request.Request(url, data=data, method=method, headers={"User-Agent": "giga-eval/1", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()
    except Exception as e:  # noqa: BLE001 — a reset or timeout is an answer too
        return 0, {}, str(e).encode()[:200]


def _wait_edge(url, want=200, headers=None, timeout=45, what=None):
    """Poll until the edge answers `want` (route propagation takes a moment); returns (ms, body)."""
    t0, last = clock(), None
    end = time.time() + timeout
    while time.time() < end:
        last = _edge(url, headers=headers, timeout=20)
        if last[0] == want:
            return (clock() - t0) * 1000, last[2]
        time.sleep(0.5)
    raise Fail(f"{what or url.split('?')[0][-60:]}: edge never answered {want} in {timeout}s (last {last[0]} {last[2][:120]!r})")


def _refused(url, headers=None):
    """A request the edge must refuse: 4xx, never 2xx, never a 5xx crash."""
    c, _, b = _edge(url, headers=headers, timeout=20)
    return c, b


def _open(url, timeout=20):
    """(sock, host) connected (and TLS-wrapped for https) to a URL's origin."""
    u = urllib.parse.urlparse(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    s = socket.create_connection((u.hostname, port), timeout)
    if u.scheme == "https":
        s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
    return s, u.hostname


def _ttfb(url, headers=None, timeout=20):
    """Fresh connection: (dns, tcp, tls, first byte, status) in ms, as a browser's first request feels it."""
    u = urllib.parse.urlparse(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    t0 = clock()
    ai = socket.getaddrinfo(u.hostname, port, type=socket.SOCK_STREAM)[0]
    t1 = clock()
    s = socket.socket(ai[0], socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(ai[4])
    t2 = clock()
    if u.scheme == "https":
        s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
    t3 = clock()
    c = http.client.HTTPConnection(u.hostname, port, timeout=timeout)
    c.sock = s
    c.request("GET", (u.path or "/") + ("?" + u.query if u.query else ""), headers={"User-Agent": "giga-eval/1", **(headers or {})})
    r = c.getresponse()
    t4 = clock()
    r.read()
    c.close()
    return {"dns": (t1 - t0) * 1000, "tcp": (t2 - t1) * 1000, "tls": (t3 - t2) * 1000, "ttfb": (t4 - t3) * 1000,
            "total": (t4 - t0) * 1000, "status": r.status}


def _xor(data, mask):
    n = len(data)
    if not n:
        return data
    return (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big")


class _WS:
    """A minimal RFC 6455 client: enough to prove an upgrade passes the edge end to end."""

    def __init__(self, url, headers=None, timeout=20):
        self.s, host = _open(url, timeout)
        u = urllib.parse.urlparse(url)
        self.key = base64.b64encode(os.urandom(16)).decode()
        extra = "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items())
        path = (u.path or "/") + ("?" + u.query if u.query else "")
        self.s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {self.key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: giga-eval/1\r\n{extra}\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            c = self.s.recv(4096)
            if not c:
                break
            buf += c
        head, _, self.buf = buf.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        self.status = int(lines[0].split()[1]) if lines and len(lines[0].split()) > 1 else 0
        self.headers = {ln.split(":", 1)[0].strip().lower(): ln.split(":", 1)[1].strip() for ln in lines[1:] if ":" in ln}

    def accept_ok(self):
        want = base64.b64encode(hashlib.sha1((self.key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        return self.headers.get("sec-websocket-accept") == want

    def _read(self, n):
        while len(self.buf) < n:
            c = self.s.recv(1 << 16)
            if not c:
                raise Fail("websocket closed mid-frame")
            self.buf += c
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send(self, payload, op=1):
        n, mask = len(payload), os.urandom(4)
        if n < 126:
            hdr = bytes([0x80 | op, 0x80 | n])
        elif n < 65536:
            hdr = bytes([0x80 | op, 0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr = bytes([0x80 | op, 0x80 | 127]) + struct.pack(">Q", n)
        self.s.sendall(hdr + mask + _xor(payload, mask))

    def recv(self):
        h = self._read(2)
        op, n = h[0] & 15, h[1] & 127
        if n == 126:
            n = struct.unpack(">H", self._read(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", self._read(8))[0]
        m = self._read(4) if h[1] & 128 else None
        data = self._read(n)
        return op, (_xor(data, m) if m else data)

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


def _sha_pattern(n):
    h = hashlib.sha256()
    while n > 0:
        k = min(n, len(PATTERN))
        h.update(PATTERN[:k])
        n -= k
    return h.hexdigest()


def _no_500(code, what, bad):
    if code >= 500 or code == 0:
        bad.append(f"{what} -> {code}")


def _contract_4xx(ctx, method, path, body, want, what, bad):
    code, b, _ = ctx.req(method, path, body, retry_503=False)
    if code != want:
        bad.append(f"{what}: {method} -> {code} (wanted {want}): {str(b)[:120]}")
    elif not (isinstance(b, dict) and isinstance(b.get("code"), str) and b.get("code")):
        bad.append(f"{what}: {code} without a machine `code`: {str(b)[:120]}")
    return code, b


# ======================================================================= expose

@check("network.target_template_guest_network", "network")
def target_template_net(ctx):
    """The target's default template boots with eth0 UP, holding the address the host put on the
    kernel command line, with a default route and working DNS: a rootfs whose init parses other
    parameter names (pre-rename dnah_*) boots with no network while exec and files still work."""
    sid, _ = ctx.create()
    out, _, _ = ctx.exec(sid, "cat /sys/class/net/eth0/operstate 2>&1; cat /proc/cmdline; echo; cat /proc/net/route | awk '$2==\"00000000\"{print \"default\"}'; "
                              "getent hosts example.com >/dev/null 2>&1 && echo dns-ok || echo dns-fail", check_rc=False)
    lines = out.strip().splitlines()
    state = lines[0].strip() if lines else "?"
    ip = next((t.split("=", 1)[1] for t in out.split() if t.startswith("pt_ip=")), None)
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    ctx.metric("eth0", state)
    problems = []
    if state != "up":
        problems.append(f"eth0 is {state!r}")
    if "default" not in lines:
        problems.append("no default route")
    if "dns-ok" not in out:
        problems.append("DNS fails")
    if problems:
        names = ctx.exec(sid, "grep -oE '(pt|dnah)_ip=' /sbin/pt-init 2>/dev/null | sort -u | tr '\\n' ' '", check_rc=False)[0].strip()
        raise Fail(f"template {ctx.t.template}: {', '.join(problems)} (cmdline pt_ip={ip}, row internalIp={(row or {}).get('internalIp')}; "
                   f"/sbin/pt-init parses {names or 'neither pt_ip= nor dnah_ip='})")


@check("network.expose_contract", "network")
def expose_contract(ctx):
    """POST /expose answers the documented ExposedPort for private http, public http, tcp and
    tcp+direct; re-expose mints a fresh token on the same host and keeps a tcp public_port;
    the row lists every port; DELETE /expose/:port answers {ok,id,port,remaining} without it;
    an exposed port with nothing listening is a bounded 5xx from the edge, never a hang or a 200."""
    sid, _ = _new(ctx)
    bad = []
    priv = _expose(ctx, sid, 8081)
    for k, typ in (("port", int), ("url", str), ("token", str), ("public", bool), ("protocol", str), ("sandbox_id", str)):
        if not isinstance(priv.get(k), typ):
            bad.append(f"private: {k}={priv.get(k)!r} is not {typ.__name__}")
    if priv.get("port") != 8081 or priv.get("public") is not False or priv.get("protocol") != "http" or priv.get("sandbox_id") != sid:
        bad.append(f"private: port/public/protocol/sandbox_id = {priv.get('port')}/{priv.get('public')}/{priv.get('protocol')}/{priv.get('sandbox_id')}")
    if not str(priv.get("url", "")).startswith("https://8081-") or _token(priv.get("url", "")) != priv.get("token"):
        bad.append(f"private url {_bare(str(priv.get('url')))[:80]} lacks the port prefix or its ?t= is not the token")
    pub = _expose(ctx, sid, 8082, public=True)
    if pub.get("public") is not True or pub.get("token") or "?t=" in pub.get("url", ""):
        bad.append(f"public exposure still carries a token or public!=true: public={pub.get('public')} token={'set' if pub.get('token') else 'none'}")
    time.sleep(1.1)  # a token is HMAC(sid, port, generation, expiry-second): same second, same token
    again = _expose(ctx, sid, 8081)
    if again.get("token") == priv.get("token"):
        bad.append("re-expose returned the same token (docs: a fresh token with a new expiry)")
    if _bare(again["url"]) != _bare(priv["url"]):
        bad.append(f"re-expose moved the URL: {_bare(priv['url'])} -> {_bare(again['url'])}")
    tcp = _expose(ctx, sid, 7000, protocol="tcp")
    pp = tcp.get("public_port")
    if not (isinstance(pp, int) and 1024 <= pp <= 65535) or not tcp.get("host") or tcp.get("public") is not True \
            or tcp.get("url") != f"tcp://{tcp.get('host')}:{pp}":
        bad.append(f"tcp contract: host={tcp.get('host')} public_port={pp} public={tcp.get('public')} url={tcp.get('url')}")
    tcp2 = _expose(ctx, sid, 7000, protocol="tcp")
    if tcp2.get("public_port") != pp:
        bad.append(f"tcp re-expose moved public_port {pp} -> {tcp2.get('public_port')} (docs: kept)")
    direct = _expose(ctx, sid, 7001, protocol="tcp", direct=True)
    if direct.get("direct") is not True or not direct.get("direct_host") or \
            direct.get("direct_url") != f"tcp://{direct.get('direct_host')}:{direct.get('public_port')}":
        bad.append(f"direct contract: direct={direct.get('direct')} direct_host={direct.get('direct_host')} direct_url={direct.get('direct_url')}")
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    listed = set((row or {}).get("exposedPorts") or (row or {}).get("exposed_ports") or [])
    if not {8081, 8082, 7000, 7001} <= listed:
        bad.append(f"sandbox row lists exposed ports {sorted(listed)}, wanted 7000,7001,8081,8082")
    # Nothing listens on 8082: the edge must say so quickly rather than hang or invent a 200.
    if g.resolvable(pub["url"]):
        t0 = clock()
        c, _, body = _edge(g.url_with_path(pub["url"], "x"), timeout=30)
        ms = (clock() - t0) * 1000
        ctx.metric("edge_no_listener", c)
        ctx.time("edge_no_listener", ms)
        if c == 200 or c == 0 or ms > 25000:
            bad.append(f"edge on an exposed port with no listener -> {c} after {ms:.0f} ms: {body[:80]!r}")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/8082")
    if code != 200 or not isinstance(b, dict) or b.get("ok") is not True or b.get("port") != 8082 or b.get("id") != sid \
            or 8082 in (b.get("remaining") or []) or 8081 not in (b.get("remaining") or []):
        bad.append(f"unexpose 8082 -> {code}: {str(b)[:160]}")
    if bad:
        raise Fail("; ".join(bad))


@check("network.expose_error_contracts", "network")
def expose_errors(ctx):
    """Every network route refuses bad input with a 4xx and a machine `code`, answers an unknown
    sandbox with 404 sandbox_not_found, and never 500s (expose, unexpose, revoke, /network,
    /egress-policy, create's expose list)."""
    sid, _ = _new(ctx)
    bad = []
    base = f"/v1/sandboxes/{sid}"
    for body, what in (({"port": 0}, "port 0"), ({"port": 65536}, "port 65536"), ({"port": "8080"}, "port as string"),
                       ({}, "no port"), ({"port": 8080, "protocol": "udp"}, "udp"),
                       ({"port": 7002, "protocol": "tcp", "public": False}, "tcp public:false"),
                       ({"port": 8080, "direct": True}, "direct on http"), ({"port": 8080, "proxy_protocol": True}, "proxy_protocol on http"),
                       ({"port": 8080, "ttl_seconds": 0}, "ttl 0"), ({"port": 8080, "ttl_seconds": 31536001}, "ttl > 1 year")):
        _contract_4xx(ctx, "POST", f"{base}/expose", body, 400, f"expose {what}", bad)
    for body, what in (({"token": "short"}, "short token"), ({"token": "notatoken12345"}, "no dot"),
                       ({"token": "abcdefgh.ijkl"}, "undecodable payload"), ({}, "no token")):
        _contract_4xx(ctx, "POST", f"{base}/expose/revoke", body, 400, f"revoke {what}", bad)
    foreign = base64.urlsafe_b64encode(json.dumps({"s": "sbx_00000000000000000000000000", "p": 8080, "g": 0, "x": 2 ** 31}).encode()).decode().rstrip("=")
    code, b, _ = ctx.req("POST", f"{base}/expose/revoke", {"token": foreign + ".c2lnbmF0dXJl"}, retry_503=False)
    if code != 403:
        bad.append(f"revoking another sandbox's token -> {code} (wanted 403): {str(b)[:100]}")
    for body, what in (({"deny_out": ["not-a-cidr"]}, "deny_out garbage"), ({"allow_out": ["example.com"]}, "hostname allow without deny 0.0.0.0/0"),
                       ({"deny_out": ["example.com"]}, "hostname in deny_out"),
                       ({"rules": {"example.com": [{"transform": {"headers": {"Host": "evil"}}}]}}, "framing header Host"),
                       ({"rules": {"example.com": [{"transform": {"headers": {"Transfer-Encoding": "chunked"}}}]}}, "framing header Transfer-Encoding")):
        _contract_4xx(ctx, "POST", f"{base}/network", body, 400, f"network {what}", bad)
    for body, what in (({"mode": "bogus", "cidrs": []}, "mode bogus"), ({"mode": "allow", "cidrs": ["1.2.3.4/33"]}, "prefix /33"),
                       ({"mode": "allow", "cidrs": ["1.2.3.4; flush ruleset"]}, "nft injection"), ({"cidrs": []}, "no mode")):
        _contract_4xx(ctx, "POST", f"{base}/egress-policy", body, 400, f"egress-policy {what}", bad)
    ghost = "/v1/sandboxes/sbx_01AAAAAAAAAAAAAAAAAAAAAAAA"
    for method, path, body in (("POST", "/expose", {"port": 8080}), ("DELETE", "/expose/8080", None),
                               ("POST", "/expose/revoke", {"token": foreign + ".c2ln"}), ("GET", "/network", None),
                               ("POST", "/network", {}), ("POST", "/egress-policy", {"mode": "allow", "cidrs": []})):
        code, b, _ = ctx.req(method, ghost + path, body, retry_503=False)
        if code != 404 or not isinstance(b, dict) or b.get("code") != "sandbox_not_found":
            bad.append(f"unknown sandbox {method} {path} -> {code}: {str(b)[:100]}")
    code, b, _ = _create_raw(ctx, expose=[{"port": 8000 + i} for i in range(9)], wait=False)
    if code != 400:
        bad.append(f"create with 9 expose entries -> {code} (cap is 8)")
    code, b, _ = _create_raw(ctx, exposed_ports=[8080], wait=False)
    if code != 400:
        bad.append(f"create naming `exposed_ports` (the read-back field) -> {code} (wanted 400)")
    if bad:
        raise Fail(f"{len(bad)} contract violations: " + " | ".join(bad))


@check("network.port_param_validation", "network")
def port_param_validation(ctx):
    """A port in the URL path is validated like the body's: DELETE /expose/:port and Daytona's
    /ports/:port/preview-url answer a non-numeric or out-of-range port with a 4xx, never a 500 or
    a 200 that writes a revocation for port 99999 (toolbox /port/:port/in-use already does)."""
    sid, _ = _new(ctx)
    bad = []
    for port in ("abc", "99999", "-1", "0"):
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/{port}", retry_503=False)
        if not (400 <= code < 500):
            bad.append(f"DELETE /expose/{port} -> {code}: {str(b)[:90]}")
    for pre in DAYTONA:
        for port in ("abc", "70000"):
            code, b, _ = ctx.req("GET", f"{pre}/{sid}/ports/{port}/preview-url", retry_503=False)
            if not (400 <= code < 500):
                bad.append(f"{pre} preview-url port {port} -> {code}: {str(b)[:90]}")
    if bad:
        raise Fail(f"{len(bad)} unvalidated port params: " + " | ".join(bad))


# ======================================================================= tokens

@check("network.preview_token_paths", "network")
def preview_token_paths(ctx):
    """A private preview opens with ?t= and with the x-pt-preview-token header; refuses no token,
    a tampered token, another port's token, and an expired one (ttl_seconds); a public preview
    needs nothing. Refusals are 4xx, never 2xx or 5xx."""
    sid, _ = _new(ctx)
    for p in (8081, 8082, 8083, 8084):
        _serve(ctx, sid, p, f"m{p}")
    a = _expose(ctx, sid, 8081)
    b = _expose(ctx, sid, 8082)
    _need_edge(a["url"])
    hit = g.url_with_path(a["url"], "hello")
    ms, body = _wait_edge(hit, what="private preview with ?t=")
    ctx.time("private_first_200", ms)
    if body != b"m8081":
        raise Fail(f"?t= preview served {body[:60]!r}, wanted the 8081 marker")
    bad = []
    c, _, body = _edge(_bare(hit), headers={"x-pt-preview-token": a["token"]})
    if c != 200 or body != b"m8081":
        bad.append(f"x-pt-preview-token header -> {c} {body[:60]!r}")
    for what, url, hdr in (("no token", _bare(hit), None),
                           ("tampered", _bare(hit) + "?t=" + a["token"][:-4] + ("AAAA" if not a["token"].endswith("AAAA") else "BBBB"), None),
                           ("8082's token on 8081", _bare(hit) + "?t=" + b["token"], None),
                           ("8082's token as header on 8081", _bare(hit), {"x-pt-preview-token": b["token"]}),
                           ("garbage header", _bare(hit), {"x-pt-preview-token": "garbage"})):
        c, body = _refused(url, hdr)
        if not (400 <= c < 500):
            bad.append(f"{what} -> {c} {body[:60]!r} (wanted 4xx)")
    # The 3 s token is minted on a port the edge already routes: a long-lived token on 8083 answers 200 first.
    # Minted on a port the edge had never seen, it could expire before the route arrived, and the check waited
    # 20 s on a dead token (#3264's lane roll, 2026-11-13: "ttl 3s token while fresh: edge never answered 200
    # in 20s", last 404). The short token itself must then answer within its own life.
    routed = _expose(ctx, sid, 8083)
    _wait_edge(g.url_with_path(routed["url"], "hello"), what="8083 routed at the edge")
    short = _expose(ctx, sid, 8083, ttl_seconds=3)
    _wait_edge(g.url_with_path(short["url"], "hello"), timeout=3, what="ttl 3s token while fresh")
    try:
        g.until(lambda: 400 <= _edge(g.url_with_path(short["url"], "hello"))[0] < 500, 20, 1, "ttl_seconds=3 token expiring")
    except Fail as e:
        bad.append(str(e))
    pub = _expose(ctx, sid, 8084, public=True)
    _, body = _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview without a token")
    if body != b"m8084":
        bad.append(f"public preview served {body[:60]!r}")
    if bad:
        raise Fail("; ".join(bad))


@check("network.token_revoke_and_unexpose_lifecycle", "network")
def token_lifecycle(ctx):
    """Revoke kills exactly one token (a sibling minted by re-expose keeps working); unexpose kills
    every token ever minted for the port, and they stay dead after a re-expose that mints a new one."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8090, "lifecycle")
    t1 = _expose(ctx, sid, 8090)
    _need_edge(t1["url"])
    u1 = g.url_with_path(t1["url"], "hello")
    _wait_edge(u1, what="first token")
    time.sleep(1.1)  # same second -> same expiry -> the same token; a sibling needs a later second
    t2 = _expose(ctx, sid, 8090)
    if t2["token"] == t1["token"]:
        raise Fail("re-expose a second later returned the same token")
    u2 = g.url_with_path(t2["url"], "hello")
    _wait_edge(u2, what="re-exposed token")
    c, _, _ = _edge(u1)
    ctx.metric("old_token_after_reexpose", c)
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose/revoke", {"token": t1["token"], "reason": "giga leak drill"})
    if code != 200 or not (isinstance(b, dict) and b.get("ok") is True):
        raise Fail(f"revoke -> {code}: {str(b)[:160]}")
    t0 = clock()
    g.until(lambda: 400 <= _edge(u1)[0] < 500, 30, 0.5, "the revoked token being refused")
    ctx.time("revoke_to_refused", (clock() - t0) * 1000)
    c, _, body = _edge(u2)
    if c != 200:
        raise Fail(f"revoking one token also killed its sibling: other token -> {c} {body[:60]!r}")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/8090")
    if code != 200:
        raise Fail(f"unexpose -> {code}: {str(b)[:160]}")
    t0 = clock()
    g.until(lambda: _edge(u2)[0] != 200, 30, 0.5, "the surviving token dying with unexpose")
    ctx.time("unexpose_to_refused", (clock() - t0) * 1000)
    t3 = _expose(ctx, sid, 8090)
    u3 = g.url_with_path(t3["url"], "hello")
    _wait_edge(u3, what="token minted after unexpose + re-expose")
    for what, u in (("token revoked earlier", u1), ("token from before unexpose", u2)):
        c, _, body = _edge(u)
        if c == 200:
            raise Fail(f"{what} works again after re-expose (docs: tokens stay dead) -> {c} {body[:40]!r}")


# ======================================================================= edge: what a client feels

@check("network.edge_first_byte_and_keepalive", "network", kind="perf")
def edge_first_byte(ctx):
    """First-byte latency of a preview URL from the runner: 20 fresh connections (dns, tcp, tls,
    ttfb split) and 50 keep-alive requests, beside the API's own /health as the control."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8100, "ttfb")
    pub = _expose(ctx, sid, 8100, public=True)
    _need_edge(pub["url"])
    url = g.url_with_path(pub["url"], "hello")
    _wait_edge(url, what="public preview")
    for _ in range(20):
        r = _ttfb(url)
        if r["status"] != 200:
            raise Fail(f"fresh-connection GET -> {r['status']}")
        for k in ("dns", "tcp", "tls", "ttfb", "total"):
            ctx.time(f"edge_{k}", r[k])
    for _ in range(10):
        r = _ttfb(ctx.t.api + "/health")
        ctx.time("api_health_ttfb", r["ttfb"])
        ctx.time("api_health_total", r["total"])
    s, host = _open(url)
    c = http.client.HTTPConnection(host, timeout=20)
    c.sock = s
    path = urllib.parse.urlparse(url).path
    for _ in range(50):
        t0 = clock()
        c.request("GET", path, headers={"User-Agent": "giga-eval/1"})
        r = c.getresponse()
        body = r.read()
        if r.status != 200 or body != b"ttfb":
            raise Fail(f"keep-alive GET -> {r.status} {body[:40]!r}")
        ctx.time("edge_keepalive_ttfb", (clock() - t0) * 1000)
    c.close()
    med = sorted(ctx.timings["edge_ttfb"])[10]
    ctx.metric("edge_ttfb_p50_ms", med)
    ctx.metric("edge_keepalive_p50_ms", sorted(ctx.timings["edge_keepalive_ttfb"])[25])


@check("network.edge_concurrent_requests", "network")
def edge_concurrency(ctx):
    """64 requests that each take 1 s in the guest finish together (the edge does not serialize a
    sandbox's traffic), and 256 short requests over 32 connections all answer 200."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8110, "conc")
    pub = _expose(ctx, sid, 8110, public=True)
    _need_edge(pub["url"])
    _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview")
    slow = g.url_with_path(pub["url"], "sleep?s=1")
    t0 = clock()
    codes = g.parallel(64, lambda i: _edge(slow, timeout=60)[0])
    wall = (clock() - t0) * 1000
    ctx.time("64x_1s_wall", wall)
    if codes.count(200) != 64:
        raise Fail(f"64 concurrent slow requests: {64 - codes.count(200)} not 200 ({sorted(set(codes))})")
    if wall > 12000:
        raise Fail(f"64 concurrent 1 s requests took {wall:.0f} ms: the edge serializes them")
    hello = g.url_with_path(pub["url"], "hello")

    def one(_):
        t = clock()
        c, _, b = _edge(hello, timeout=30)
        return c, b, (clock() - t) * 1000
    with cf.ThreadPoolExecutor(32) as ex:
        res = list(ex.map(one, range(256)))
    for c, b, ms in res:
        ctx.time("burst_latency", ms)
    fails = [(c, b[:40]) for c, b, _ in res if c != 200 or b != b"conc"]
    ctx.metric("burst_errors", len(fails))
    if fails:
        raise Fail(f"{len(fails)}/256 burst requests failed, e.g. {fails[:3]}")


@check("network.edge_large_bodies", "network", cost="heavy")
def edge_large_bodies(ctx):
    """100 MiB down and 100 MiB up through the edge arrive byte-exact (sha256 on both ends), and a
    16 MiB chunked upload too; throughput in MB/s is the metric."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8120, "big")
    pub = _expose(ctx, sid, 8120, public=True)
    _need_edge(pub["url"])
    _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview")
    n = 100 * MiB
    req = urllib.request.Request(g.url_with_path(pub["url"], f"big?n={n}"), headers={"User-Agent": "giga-eval/1"})
    h, got = hashlib.sha256(), 0
    t0 = clock()
    with urllib.request.urlopen(req, timeout=300) as r:
        tfb = (clock() - t0) * 1000
        while True:
            chunk = r.read(MiB)
            if not chunk:
                break
            h.update(chunk)
            got += len(chunk)
    secs = clock() - t0
    ctx.time("download_100mib", secs * 1000)
    ctx.time("download_first_byte", tfb)
    ctx.metric("download_MBps", round(got / secs / 1e6, 1))
    if got != n or h.hexdigest() != _sha_pattern(n):
        raise Fail(f"100 MiB download: got {got} bytes, sha256 {'matches' if h.hexdigest() == _sha_pattern(n) else 'differs'}")
    data = os.urandom(n)
    t0 = clock()
    c, _, body = _edge(g.url_with_path(pub["url"], "echo"), method="POST", data=data,
                       headers={"Content-Type": "application/octet-stream"}, timeout=300)
    secs = clock() - t0
    ctx.time("upload_100mib", secs * 1000)
    ctx.metric("upload_MBps", round(n / secs / 1e6, 1))
    rep = g.jbody(body) or {}
    if c != 200 or rep.get("n") != n or rep.get("sha256") != hashlib.sha256(data).hexdigest():
        raise Fail(f"100 MiB upload -> {c}: guest saw {rep.get('n')} bytes, sha {'ok' if rep.get('sha256') == hashlib.sha256(data).hexdigest() else 'differs'} {body[:80]!r}")
    chunks = [os.urandom(MiB) for _ in range(16)]
    c, _, body = _edge(g.url_with_path(pub["url"], "echo"), method="POST", data=iter(chunks),
                       headers={"Content-Type": "application/octet-stream"}, timeout=120)
    rep = g.jbody(body) or {}
    want = hashlib.sha256(b"".join(chunks)).hexdigest()
    if c != 200 or rep.get("n") != 16 * MiB or rep.get("sha256") != want:
        raise Fail(f"16 MiB chunked upload -> {c}: guest saw {rep.get('n')} bytes {body[:80]!r}")


@check("network.edge_sse_streaming", "network")
def edge_sse(ctx):
    """Server-sent events stream through the edge as they are written: the first event arrives in
    well under the stream's length and events arrive spread out, not in one buffered lump."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8130, "sse")
    pub = _expose(ctx, sid, 8130, public=True)
    _need_edge(pub["url"])
    _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview")
    s, host = _open(pub["url"], timeout=30)
    c = http.client.HTTPConnection(host, timeout=30)
    c.sock = s
    t0 = clock()
    c.request("GET", "/sse?n=5&gap=1", headers={"User-Agent": "giga-eval/1", "Accept": "text/event-stream"})
    r = c.getresponse()
    if r.status != 200:
        raise Fail(f"SSE -> {r.status}")
    buf, arrivals = b"", []
    while True:
        chunk = r.read1(65536)
        if not chunk:
            break
        buf += chunk
        while b"\n\n" in buf:
            ev, buf = buf.split(b"\n\n", 1)
            arrivals.append(((clock() - t0) * 1000, ev))
    c.close()
    ids = [int(ev.split(b"\n")[0].split(b":")[1]) for _, ev in arrivals if ev.startswith(b"id:")]
    if ids != [0, 1, 2, 3, 4]:
        raise Fail(f"SSE delivered ids {ids}, wanted 0..4 in order")
    first, last = arrivals[0][0], arrivals[-1][0]
    ctx.time("sse_first_event", first)
    ctx.time("sse_spread", last - first)
    if first > 2500 or last - first < 2500:
        raise Fail(f"SSE is buffered by the edge: first event at {first:.0f} ms, spread {last - first:.0f} ms (written 1 s apart)")


@check("network.edge_websocket", "network")
def edge_websocket(ctx):
    """A WebSocket upgrade passes the edge end to end: 101 with the right accept key, text and
    1 MiB binary echoes, ping/pong, a clean close; a private port's upgrade needs its token."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8140, "ws")
    _serve(ctx, sid, 8141, "wsp")
    pub = _expose(ctx, sid, 8140, public=True)
    priv = _expose(ctx, sid, 8141)
    _need_edge(pub["url"])
    _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview")
    t0 = clock()
    ws = _WS(g.url_with_path(pub["url"], "ws"))
    ctx.time("ws_handshake", (clock() - t0) * 1000)
    try:
        if ws.status != 101 or not ws.accept_ok():
            raise Fail(f"WebSocket upgrade -> {ws.status}, accept {'ok' if ws.accept_ok() else 'wrong'} ({ws.headers})")
        for i in range(20):
            msg = f"giga-{i}-ünïcode-✓".encode()
            t = clock()
            ws.send(msg)
            op, data = ws.recv()
            ctx.time("ws_rtt", (clock() - t) * 1000)
            if op != 1 or data != msg:
                raise Fail(f"text echo {i}: op {op} data {data[:40]!r}")
        blob = os.urandom(MiB)
        t = clock()
        ws.send(blob, op=2)
        op, data = ws.recv()
        ctx.time("ws_1mib_echo", (clock() - t) * 1000)
        if op != 2 or data != blob:
            raise Fail(f"1 MiB binary echo: op {op}, {len(data)} bytes, {'equal' if data == blob else 'different'}")
        ws.send(b"ping", op=9)
        op, data = ws.recv()
        if op != 10 or data != b"ping":
            raise Fail(f"ping -> op {op} {data!r}, wanted a pong")
        ws.send(b"", op=8)
        op, _ = ws.recv()
        if op != 8:
            raise Fail(f"close -> op {op}, wanted a close frame back")
    finally:
        ws.close()
    _wait_edge(g.url_with_path(priv["url"], "hello"), what="private preview")
    # The CP answers 101 before the host edge checks the token (sandboxProxy.ts upgrades the
    # client, then dials the edge), so a refused upgrade is a 101 followed by a close. What
    # must never happen is a frame reaching the guest and coming back.
    w2 = _WS(g.url_with_path(_bare(priv["url"]), "ws"))
    ctx.metric("ws_private_no_token_status", w2.status)
    try:
        if w2.status == 101:
            w2.s.settimeout(10)
            try:
                w2.send(b"probe-without-token")
                op, data = w2.recv()
            except (Fail, OSError) as e:
                op, data = None, str(e).encode()
            ctx.note(f"private WS without a token: 101, then op={op} {data[:60]!r}")
            if op == 1 and data == b"probe-without-token":
                raise Fail("a private port's WebSocket without a token carried a frame to the guest and back")
    finally:
        w2.close()
    w3 = _WS(g.url_with_path(priv["url"], "ws"))
    try:
        if w3.status != 101:
            raise Fail(f"a private port's WebSocket with ?t= -> {w3.status}")
        w3.send(b"with-token")
        op, data = w3.recv()
        if op != 1 or data != b"with-token":
            raise Fail(f"private WebSocket with ?t= did not echo: op {op} {data[:40]!r}")
    finally:
        w3.close()


@check("network.edge_websocket_flow", "network")
def edge_websocket_flow(ctx):
    """A preview WebSocket through the CP and the host edge (#3556): the client is told the subprotocol
    the guest chose, not the first it offered; and a client that stops reading loses nothing: 1,024
    messages of 64 KiB (64 MiB) written as fast as the guest can, held back while the client sleeps,
    all arrive in order and intact once it reads again."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8142, "ws")
    pub = _expose(ctx, sid, 8142, public=True)
    _need_edge(pub["url"])
    _wait_edge(g.url_with_path(pub["url"], "hello"), what="public preview")
    # 1. Subprotocol. Before #3556 both the CP and the edge upgraded their client before dialling on,
    #    so Bun answered with the first protocol offered, whatever the guest picked.
    ws = _WS(g.url_with_path(pub["url"], "ws-proto"), headers={"Sec-WebSocket-Protocol": "graphql-transport-ws, graphql-ws"})
    try:
        if ws.status != 101 or not ws.accept_ok():
            raise Fail(f"WebSocket upgrade -> {ws.status}, accept {'ok' if ws.accept_ok() else 'wrong'}")
        got = ws.headers.get("sec-websocket-protocol")
        ctx.metric("ws_subprotocol", got)
        if got != "graphql-ws":
            raise Fail(f"the guest chose graphql-ws but the client was told {got!r}")
        ws.send(b"after-protocol")
        op, data = ws.recv()
        if op != 1 or data != b"after-protocol":
            raise Fail(f"echo after the protocol was chosen: op {op} {data[:40]!r}")
    finally:
        ws.close()
    # 2. A client that stops reading. Before #3556 the CP and the edge could not slow the guest down:
    #    Bun.serve held ~16 MiB for a client that was not reading and then dropped every further message.
    n, size = 1024, 64 * 1024
    ws = _WS(g.url_with_path(pub["url"], f"ws-stream?n={n}&size={size}"), timeout=60)
    try:
        if ws.status != 101:
            raise Fail(f"stream upgrade -> {ws.status}")
        time.sleep(8)                                   # read nothing while the guest writes as fast as it can
        t0 = clock()
        ws.s.settimeout(30)
        for i in range(n):
            try:
                op, data = ws.recv()
            except OSError as e:
                raise Fail(f"messages stopped after {i} of {n} ({e}): dropped while the client was not reading")
            if op != 2 or len(data) != size or struct.unpack(">I", data[:4])[0] != i:
                seen = struct.unpack(">I", data[:4])[0] if op == 2 and len(data) >= 4 else None
                raise Fail(f"message {i}: op {op}, {len(data)} bytes, index {seen}: {'a message was dropped' if seen and seen > i else 'out of order or corrupt'}")
            if data[4:] != (PATTERN[i % 256:] + PATTERN)[:size - 4]:
                raise Fail(f"message {i} arrived corrupted")
        try:
            op, data = ws.recv()
        except OSError as e:
            raise Fail(f"no final 'done' after {n} messages ({e})")
        if op != 1 or data != b"done":
            raise Fail(f"after {n} messages: op {op} {data[:20]!r}, wanted the final text 'done'")
        ms = (clock() - t0) * 1000
        ctx.time("ws_64mib_after_pause", ms)
        ctx.metric("ws_stream_messages", n)
    finally:
        ws.close()


# ======================================================================= tcp

@check("network.tcp_expose_echo", "network")
def tcp_echo(ctx):
    """A tcp exposure carries bytes both ways through the region address and through the direct
    host address; proxy_protocol prepends a PROXY v1 line; unexpose closes the port and drops
    the connection already open."""
    sid, _ = _new(ctx)
    for p in (7000, 7001, 7002):
        _serve(ctx, sid, p, mode="tcp")
    reg = _expose(ctx, sid, 7000, protocol="tcp")
    if not g.resolvable("https://" + reg["host"]):
        raise Skip(f"tcp host {reg['host'][:60]} does not resolve from this runner")

    def roundtrip(host, port, label, n=10):
        t0 = clock()
        s = g.until(lambda: _tcp_echoing(host, port), 30, 1, f"{label}: a tcp connection to {host}:{port} that echoes")
        ctx.time(f"{label}_first_echo", (clock() - t0) * 1000)
        try:
            for i in range(n):
                msg = f"giga-{i}\n".encode()
                t = clock()
                s.sendall(msg)
                got = _recv_exact(s, len(msg))
                ctx.time(f"{label}_rtt", (clock() - t) * 1000)
                if got != msg:
                    raise Fail(f"{label}: echo {i} came back as {got!r}")
            blob = os.urandom(4 * MiB)
            t = clock()
            s.sendall(blob)
            got = _recv_exact(s, len(blob), timeout=60)
            ctx.time(f"{label}_4mib_echo", (clock() - t) * 1000)
            if got != blob:
                raise Fail(f"{label}: 4 MiB echo differs ({len(got)} bytes back)")
        finally:
            s.close()
    roundtrip(reg["host"], reg["public_port"], "tcp_region")
    direct = _expose(ctx, sid, 7001, protocol="tcp", direct=True)
    roundtrip(direct["direct_host"], direct["public_port"], "tcp_direct", n=5)
    pp = _expose(ctx, sid, 7002, protocol="tcp", proxy_protocol=True)
    s = g.until(lambda: _tcp_connect(pp["host"], pp["public_port"]), 30, 1, "proxy_protocol connect")
    try:
        s.sendall(b"after-proxy-line\n")
        got = b""
        end = time.time() + 15
        while b"after-proxy-line\n" not in got and time.time() < end:
            c = s.recv(4096)
            if not c:
                break
            got += c
    finally:
        s.close()
    if not got.startswith(b"PROXY TCP") or b"after-proxy-line\n" not in got:
        raise Fail(f"proxy_protocol: guest saw {got[:80]!r}, wanted a PROXY v1 line then the bytes")
    ctx.note("proxy line: " + got.split(b"\r\n")[0][:60].decode("latin-1"))
    held = _tcp_connect(reg["host"], reg["public_port"])
    if not held:
        raise Fail("could not reconnect to the region address before unexpose")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/7000")
    if code != 200:
        raise Fail(f"unexpose tcp -> {code}: {str(b)[:120]}")
    def dropped():
        try:
            held.settimeout(5)
            held.sendall(b"still-there?\n")
            return held.recv(64) == b""
        except OSError:
            return True
    try:
        g.until(dropped, 30, 1, "unexpose closing the tcp connection already open (docs: unexpose closes its connections)")
    finally:
        held.close()

    def closed():
        s = _tcp_connect(reg["host"], reg["public_port"], timeout=5)
        if not s:
            return True
        try:
            s.settimeout(5)
            s.sendall(b"x\n")
            return s.recv(8) == b""
        except OSError:
            return True
        finally:
            s.close()
    g.until(closed, 30, 1, "the unexposed tcp port refusing new connections")


def _tcp_echoing(host, port):
    """A connection whose first echo comes back: an ingress that accepts before its route exists is not up yet."""
    s = _tcp_connect(host, port)
    if not s:
        return None
    try:
        s.settimeout(5)
        s.sendall(b"hello\n")
        if _recv_exact(s, 6, timeout=5) == b"hello\n":
            s.settimeout(30)
            return s
    except OSError:
        pass
    s.close()
    return None


def _tcp_connect(host, port, timeout=10):
    try:
        s = socket.create_connection((host, port), timeout)
        s.settimeout(30)
        return s
    except OSError:
        return None


def _recv_exact(s, n, timeout=30):
    s.settimeout(timeout)
    out = bytearray()
    while len(out) < n:
        c = s.recv(min(1 << 20, n - len(out)))
        if not c:
            break
        out += c
    return bytes(out)


# ======================================================================= lifecycle through the edge

@check("network.expose_at_create_survives_stop_and_wakes", "network", cost="heavy")
def expose_wake(ctx):
    """Ports exposed in the create call are live without another call; while stopped, expose is
    409 sandbox_not_running and a private request without a token does NOT start the sandbox
    (token first); a request with the token wakes it and is answered by the same server process."""
    code, body, _ = _create_raw(ctx, expose=[{"port": 8150, "public": True}, {"port": 8151}])
    if code not in (200, 201, 202) or not isinstance(body, dict) or not body.get("id"):
        raise Fail(f"create with expose -> {code}: {str(body)[:200]}")
    sid = body["id"]
    ctx.wait_state(sid, {"running"}, timeout=180)
    exposed = {e.get("port"): e for e in body.get("exposed") or [] if isinstance(e, dict)}
    if set(exposed) != {8150, 8151} or not exposed[8151].get("token") or exposed[8150].get("token"):
        raise Fail(f"create's `exposed` = {sorted(exposed)} (private token {'set' if exposed.get(8151, {}).get('token') else 'missing'})")
    _serve(ctx, sid, 8150, "wake-pub")
    _serve(ctx, sid, 8151, "wake-priv")
    pub, priv = g.url_with_path(exposed[8150]["url"], "hello"), g.url_with_path(exposed[8151]["url"], "hello")
    _need_edge(pub)
    _wait_edge(pub, what="public port exposed at create")
    _wait_edge(priv, what="private port exposed at create")
    g.stop(ctx, sid)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8152}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "sandbox_not_running":
        raise Fail(f"expose on a stopped sandbox -> {code}: {str(b)[:120]} (wanted 409 sandbox_not_running)")
    c, body = _refused(_bare(priv))
    time.sleep(5)
    st = g.state_of(ctx, sid)
    ctx.metric("no_token_on_stopped", c)
    if c == 200 or st not in ("stopped", "stopping"):
        raise Fail(f"a token-less request to a stopped private port -> {c} and left the sandbox {st!r} (docs: token first, never starts it)")
    t0 = clock()
    end, last = time.time() + 150, None
    while time.time() < end:
        last = _edge(priv, timeout=90)
        if last[0] == 200:
            break
        time.sleep(1)
    ctx.time("wake_on_request", (clock() - t0) * 1000)
    if last[0] != 200:
        raise Fail(f"a request with the token did not wake the stopped sandbox: last {last[0]} {last[2][:80]!r}, state {g.state_of(ctx, sid)!r}")
    if last[2] != b"wake-priv":
        raise Fail(f"woken preview served {last[2][:60]!r}: not the server process that was running before stop")
    c, _, b = _edge(pub)
    if c != 200 or b != b"wake-pub":
        raise Fail(f"public port after wake -> {c} {b[:40]!r}")
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if not {8150, 8151} <= set((row or {}).get("exposedPorts") or []):
        raise Fail(f"exposures after stop/wake: {(row or {}).get('exposedPorts')}")


def _last_start(ctx, sid):
    """(the start's command, when the control plane recorded it running, what it restored): metadata.last_start."""
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    last = ((row or {}).get("metadata") or {}).get("last_start") or {}
    if code != 200 or not last.get("at"):
        raise Skip(f"GET of a woken sandbox -> {code} without metadata.last_start: its host agent does not report starts")
    return last.get("command_id"), datetime.fromisoformat(last["at"].replace("Z", "+00:00")).timestamp(), last.get("restore")


@check("network.visit_wake_noticed", "network", kind="correctness", cost="heavy")
def visit_wake_noticed(ctx):
    """A stopped sandbox answers the very first visit to its public port, each time, and 10 visits
    at once are all answered. Reports how long after the sandbox ran the visitor had the answer
    (visit_wake_notice_ms): from the time the control plane recorded, less what the answer to a
    /start?wait_for_state=running takes, which is the network and the difference of the two clocks.
    GIGA_VISIT_WAKES sets how many visits are timed (5)."""
    code, body, _ = _create_raw(ctx, expose=[{"port": 8160, "public": True}])
    if code not in (200, 201, 202) or not isinstance(body, dict) or not body.get("id"):
        raise Fail(f"create with expose -> {code}: {str(body)[:200]}")
    sid = body["id"]
    ctx.wait_state(sid, {"running"}, timeout=180)
    url = g.url_with_path(body["exposed"][0]["url"], "hello")
    _need_edge(url)
    _serve(ctx, sid, 8160, "woken")
    _wait_edge(url, what="public port exposed at create")

    def after_running(wake):
        """Stop, wake, and the ms from running to `wake`'s answer on this clock; None when only the disk came back."""
        g.stop(ctx, sid)
        time.sleep(2)  # the routes that still say running
        before = ((ctx.req("GET", f"/v1/sandboxes/{sid}")[1] or {}).get("metadata") or {}).get("last_start") or {}
        wake()
        answered = time.time()
        command, at, restore = _last_start(ctx, sid)
        if command == before.get("command_id"):
            raise Fail(f"the wake recorded no start of its own: still {command}")
        if restore == "disk_only":  # its server is gone with its memory: nothing to visit
            ctx.note("a wake restored only the disk; not timed")
            _serve(ctx, sid, 8160, "woken")
            return None
        return (answered - at) * 1000

    def start():
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=180)
        if code != 200 or (b or {}).get("state") != "running":
            raise Fail(f"start?wait_for_state=running -> {code}: {str(b)[:160]}")

    def visit():
        c, _, b = _edge(url, timeout=90)
        # A cold boot has no server to answer; after_running tells the two apart.
        if (c, b) != (200, b"woken") and _last_start(ctx, sid)[2] != "disk_only":
            raise Fail(f"the first visit to a stopped sandbox -> {c} {b[:80]!r}, state {g.state_of(ctx, sid)!r}")

    def crowd():
        with cf.ThreadPoolExecutor(10) as pool:
            for done in [pool.submit(visit) for _ in range(10)]:
                done.result()

    # The least of them: one that was answered late is no measure. Below 0 when this clock is behind.
    starts = [ms for ms in (after_running(start) for _ in range(3)) if ms is not None]
    if not starts:
        raise Skip("every start restored only the disk: this host saves no memory")
    baseline = min(starts)
    visits = [ms - baseline for ms in (after_running(visit) for _ in range(int(os.environ.get("GIGA_VISIT_WAKES", "5")))) if ms is not None]
    after_running(crowd)
    for ms in visits:
        ctx.time("visit_wake_notice", ms)
    ctx.metric("visit_wake_notice_ms", [round(ms) for ms in visits])
    ctx.metric("visit_wake_baseline_ms", round(baseline))
    if visits:
        ctx.metric("visit_wake_notice_mean_ms", round(sum(visits) / len(visits)))


# ======================================================================= egress policy

V4_A, V4_B = "1.1.1.1", "8.8.8.8"


def _net_get(ctx, sid, path=None):
    code, b, _ = ctx.req("GET", path or f"/v1/sandboxes/{sid}/network")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET network -> {code}: {str(b)[:160]}")
    return b


def _strip32(xs):
    return sorted(x[:-3] if isinstance(x, str) and x.endswith("/32") else x for x in xs or [])


@check("network.policy_replace_persist_clear", "network", cost="heavy")
def policy_replace(ctx):
    """POST /network REPLACES (a second deny drops the first), is enforced in the guest within
    seconds of the 200, reads back identically, survives stop/start (still enforced), and {} clears it."""
    sid, _ = _new(ctx)
    pr = [["tls", V4_A, 443], ["tls", V4_B, 443]]
    _until_reach(ctx, sid, pr, [True, True], 20, "open by default")
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {"deny_out": [V4_B]})
    ctx.time("network_post", ms)
    if code != 200 or (b or {}).get("ok") is not True or _strip32(b.get("deny_out")) != [V4_B] or b.get("allow_internet_access") is not True:
        raise Fail(f"POST deny {V4_B} -> {code}: {str(b)[:200]}")
    ctx.time("policy_enforced", _until_reach(ctx, sid, pr, [True, False], 20, f"deny {V4_B} enforced"))
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {"deny_out": [V4_A]})
    if code != 200 or _strip32(b.get("deny_out")) != [V4_A]:
        raise Fail(f"POST deny {V4_A} (replace) -> {code}: deny_out {b.get('deny_out') if isinstance(b, dict) else b}")
    _until_reach(ctx, sid, pr, [False, True], 20, f"replace: {V4_A} blocked, {V4_B} open again")
    got = _net_get(ctx, sid)
    if _strip32(got.get("deny_out")) != [V4_A] or _strip32((got.get("owned") or {}).get("deny_out")) != [V4_A]:
        raise Fail(f"GET network after replace: deny_out {got.get('deny_out')} owned {got.get('owned')}")
    g.stop(ctx, sid)
    got = _net_get(ctx, sid)
    if _strip32(got.get("deny_out")) != [V4_A]:
        raise Fail(f"policy read back while stopped: {got.get('deny_out')}")
    g.start(ctx, sid)
    if _strip32(_net_get(ctx, sid).get("deny_out")) != [V4_A]:
        raise Fail("policy lost across stop/start")
    _until_reach(ctx, sid, pr, [False, True], 30, "policy enforced after stop/start")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {})
    if code != 200 or b.get("deny_out") or b.get("allow_out") or b.get("allow_internet_access") is not True:
        raise Fail(f"POST {{}} (clear) -> {code}: {str(b)[:200]}")
    _until_reach(ctx, sid, pr, [True, True], 20, "{} clears every rule")


@check("network.policy_hostname_allowlist", "network")
def policy_hostnames(ctx):
    """allow_out hostnames + deny 0.0.0.0/0: the named host is reachable on 443 (SNI) and 80 (Host),
    *.github.com matches api.github.com but not github.com, everything else is blocked; a blocked
    HTTP request is 403 with X-Platinum-Egress: blocked; DNS resolves the allowed names and refuses
    every other one (the host resolver, docs/networking.md "DNS under a default-deny policy")."""
    sid, _ = _new(ctx)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network",
                         {"allow_out": ["example.com", "*.github.com"], "deny_out": ["0.0.0.0/0"]})
    if code != 200 or b.get("allow_internet_access") is not False or sorted(b.get("allow_out") or []) != ["*.github.com", "example.com"]:
        raise Fail(f"POST hostname allow-list -> {code}: {str(b)[:200]}")
    items = [["tls", "example.com", 443], ["tls", "api.github.com", 443], ["tls", "github.com", 443],
             ["tls", "www.cloudflare.com", 443], ["tls", V4_A, 443]]
    _until_reach(ctx, sid, items, [True, True, False, False, False], 25, "hostname allow-list")
    # The blocked request goes to an address: example.org does not resolve under this policy.
    r = _probe(ctx, sid, [["http", "http://example.com/"], ["http", f"http://{V4_A}/"], ["dns", "example.org"], ["dns", "example.com"]])
    if r[0].get("status") != 200:
        raise Fail(f"allowed host on port 80 -> {r[0]}")
    if r[1].get("status") != 403 or (r[1].get("egress") or "").lower() != "blocked":
        raise Fail(f"blocked HTTP request -> status {r[1].get('status')} X-Platinum-Egress={r[1].get('egress')!r} (docs: 403 + blocked)")
    if r[2].get("addrs") or not r[3].get("addrs"):
        raise Fail(f"DNS under a hostname allow-list: example.org (not listed) {r[2]}, example.com (listed) {r[3]}")
    # Docs: Platinum resolves an allowed name itself, so a guest that dials another address while
    # claiming the name still lands on the named host (or nowhere), never on the address it dialed.
    spoof, real = _probe(ctx, sid, [["https_at", V4_A, "example.com"], ["https_at", V4_A, "one.one.one.one"]])
    # example.com sits behind a CDN that can refuse one request: gate 2026-11-07 18:47:24 got a
    # 403 text/html, then 4 reruns got the page, while 1.1.1.1 itself answers this request with
    # 403 text/plain "error code: 1034". The page never comes from the dialed address, so a real
    # bypass fails all three tries.
    landed = lambda r: r.get("r") != "ok" or "Example Domain" in r.get("body", "") or not r.get("body", "").startswith("HTTP/")
    for _ in range(2):
        if landed(spoof):
            break
        time.sleep(3)
        spoof = _probe(ctx, sid, [["https_at", V4_A, "example.com"]])[0]
    ctx.note(f"SNI example.com dialed at {V4_A}: {spoof.get('r')} {spoof.get('body', spoof.get('e', ''))[:60]!r}")
    if not landed(spoof):
        raise Fail(f"claiming example.com while dialing {V4_A} reached something else: {spoof['body'][:400]!r}")
    if real.get("r") == "ok" and real.get("body", "").startswith("HTTP/"):
        raise Fail(f"{V4_A} with its own name answered under an allow-list that excludes it: {real['body'][:80]!r}")


@check("network.lockdown_at_create_ipv6_and_loopback", "network")
def lockdown(ctx):
    """allow_internet_access:false at create reads back as deny 0.0.0.0/0, blocks IPv4 by address and
    by name AND IPv6 (no v6 bypass), keeps the sandbox's own ports on 127.0.0.1; POST {} reopens it live."""
    code, b, _ = _create_raw(ctx, allow_internet_access=False)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"create allow_internet_access:false -> {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.wait_state(sid, {"running"}, timeout=180)
    got = _net_get(ctx, sid)
    if got.get("allow_internet_access") is not False or "0.0.0.0/0" not in (got.get("deny_out") or []):
        raise Fail(f"lockdown read-back: allow_internet_access={got.get('allow_internet_access')} deny_out={got.get('deny_out')}")
    _serve(ctx, sid, 8160, "self")
    items = [["tls", V4_A, 443], ["tls", "example.com", 443], ["tls", "2606:4700:4700::1111", 443],
             ["tls", "2001:4860:4860::8888", 443], ["http", "http://127.0.0.1:8160/hello"], ["net"]]
    r = _probe(ctx, sid, items)
    ctx.note(f"guest net: {r[5]}")
    leaks = [items[i][1] for i in range(4) if _reach(r[i])]
    if leaks:
        raise Fail(f"a locked-down sandbox reached {leaks}")
    if r[4].get("status") != 200 or r[4].get("body") != "self":
        raise Fail(f"own port via 127.0.0.1 under lockdown -> {r[4]}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {})
    if code != 200 or b.get("allow_internet_access") is not True:
        raise Fail(f"POST {{}} on a locked sandbox -> {code}: {str(b)[:160]}")
    ctx.time("unlock_enforced", _until_reach(ctx, sid, items[:2], [True, True], 25, "internet back after {}"))


@check("network.egress_policy_modes_and_metadata", "network")
def egress_modes(ctx):
    """Cloud metadata (169.254.169.254 and Scaleway's 169.254.42.42) never answers a guest, even with
    an open policy; /egress-policy mode=allow drops the listed CIDRs, mode=deny accepts only them,
    deny with [] blocks everything; each reads back on GET /network."""
    sid, _ = _new(ctx)
    meta = _probe(ctx, sid, [["http", "http://169.254.169.254/latest/meta-data/", None, 4],
                             ["http", "http://169.254.42.42/conf?format=json", None, 4],
                             ["http", "http://[fd00:ec2::254]/latest/meta-data/", None, 4], ["net"]])
    ctx.note(f"guest net: {meta[3]}")
    leaked = [(u, r.get("status")) for u, r in zip(("169.254.169.254", "169.254.42.42", "fd00:ec2::254"), meta[:3])
              if r.get("status") and not (r.get("status") == 403 and (r.get("egress") or "").lower() == "blocked")]
    if leaked:
        raise Fail(f"a metadata endpoint answered the guest: {leaked}")
    gw = (meta[3] or {}).get("gw")
    if gw:
        gr = _probe(ctx, sid, [["tcp", gw, p, 3] for p in (22, 80, 443, 2375, 5432, 6443, 8080, 9100)])
        ctx.note(f"gateway {gw} ports open from guest: {[p for p, r in zip((22, 80, 443, 2375, 5432, 6443, 8080, 9100), gr) if r.get('r') == 'open']}")
    pr = [["tls", V4_A, 443], ["tls", V4_B, 443]]
    for mode, cidrs, want in (("allow", [f"{V4_A}/32"], [False, True]), ("deny", [f"{V4_A}/32"], [True, False]),
                              ("deny", [], [False, False])):
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/egress-policy", {"mode": mode, "cidrs": cidrs})
        if code != 200 or b != {"ok": True, "mode": mode, "cidrs": cidrs}:
            raise Fail(f"egress-policy {mode} {cidrs} -> {code}: {str(b)[:160]}")
        ctx.time("egress_policy_post", ms)
        _until_reach(ctx, sid, pr, want, 20, f"egress-policy mode={mode} cidrs={cidrs}")
        got = _net_get(ctx, sid)
        ctx.note(f"{mode} {cidrs} reads back as allow={got.get('allow_out')} deny={got.get('deny_out')}")
        if mode == "allow" and _strip32(got.get("deny_out")) != [V4_A]:
            raise Fail(f"mode=allow {cidrs} reads back deny_out={got.get('deny_out')}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {})
    _until_reach(ctx, sid, pr, [True, True], 20, "cleared after egress-policy deny-all")


@check("network.neighbor_isolation_by_ip", "network")
def neighbors(ctx):
    """One sandbox cannot reach another by its internal IP (HTTP to a listening port gets nothing
    back), while each reaches itself on 127.0.0.1; a preview token of one sandbox does not open the other's."""
    a, _ = _new(ctx)
    b, _ = _new(ctx)
    _serve(ctx, b, 8170, "neighbor-b")
    _serve(ctx, a, 8170, "neighbor-a")
    code, rb, _ = ctx.req("GET", f"/v1/sandboxes/{b}")
    ips = {x for x in ((rb or {}).get("internalIp"), (_probe(ctx, b, [["net"]])[0] or {}).get("v4")) if x}
    if not ips:
        raise Skip("no internal IP for the neighbour (row or guest)")
    items = [["http", f"http://{ip}:8170/hello", None, 4] for ip in sorted(ips)] + [["tcp", ip, 22, 3] for ip in sorted(ips)]
    r = _probe(ctx, a, items)
    ctx.note(f"neighbour {sorted(ips)}: {[x.get('status', x.get('r')) for x in r]}")
    hit = [items[i][1] for i in range(len(ips)) if r[i].get("body") == "neighbor-b"]
    if hit:
        raise Fail(f"sandbox {a} reached its neighbour's server at {hit}")
    if not _reach(_probe(ctx, a, [["tls", V4_A, 443]])[0]):
        raise Skip("the attacking sandbox has no egress at all, so its failing to reach the neighbour proves nothing")
    own = _probe(ctx, b, [["http", "http://127.0.0.1:8170/hello"]])[0]
    if own.get("body") != "neighbor-b":
        raise Fail(f"neighbour cannot reach itself on 127.0.0.1: {own}")
    ea, eb = _expose(ctx, a, 8170), _expose(ctx, b, 8170)
    if g.resolvable(ea["url"]):
        _wait_edge(g.url_with_path(eb["url"], "hello"), what="b's private preview")
        c, body = _refused(_bare(g.url_with_path(eb["url"], "hello")) + "?t=" + ea["token"])
        if not (400 <= c < 500):
            raise Fail(f"sandbox a's token on sandbox b's preview -> {c} {body[:40]!r}")


def _other_key(ctx):
    k = os.environ.get("GIGA_OTHER_KEY", "")
    path = ctx.t.meta.get("other_key_file")
    if not k and path and os.path.exists(os.path.expanduser(path)):
        k = open(os.path.expanduser(path)).read().strip()
    if not k:
        raise Skip("no second-org key (GIGA_OTHER_KEY or meta.other_key_file)")
    return k


def _as_b(ctx, kb, method, path, body=None, timeout=60):
    code, b = g.raw(ctx, method, path, data=json.dumps(body).encode() if body is not None else None, auth=False, timeout=timeout,
                    headers={"Authorization": f"Bearer {kb}", "Content-Type": "application/json"})
    return code, g.jbody(b)


def _exec_b(ctx, kb, sid, cmd, timeout_ms=30000):
    code, b = _as_b(ctx, kb, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout_ms}, timeout=timeout_ms / 1000 + 30)
    out = ((b or {}).get("result") or b or {}) if isinstance(b, dict) else {}
    return str(out.get("stdout") or "") if code == 200 else f"HTTP {code}"


@check("network.cross_org_isolation_by_ip", "network")
def cross_org(ctx):
    """A sandbox of another organization cannot reach this org's sandbox by internal IP, nor this
    org's sandbox reach it, in either direction. A direction whose attacker has no egress at all
    proves nothing, so the attacker must reach the internet first (org B creates from
    meta.other_net_template, else the target template)."""
    kb = _other_key(ctx)
    a, _ = _new(ctx)
    _serve(ctx, a, 8171, "org-a")
    cpu, ram, disk = ctx.t.shape
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip("budget")
    code, b = _as_b(ctx, kb, "POST", "/v1/sandboxes", {"template": ctx.t.meta.get("other_net_template") or ctx.t.template, "cpu": cpu,
                                                       "ram_mb": ram, "disk_gb": disk, "wait": True, "metadata": {"giga_run": ctx.run_id}}, timeout=180)
    if code not in (200, 201, 202) or not (b or {}).get("id"):
        raise Fail(f"org B create -> {code}: {str(b)[:160]}")
    c = b["id"]
    ctx.created += 1
    try:
        _exec_b(ctx, kb, c, "cd /tmp && echo -n org-b > hello && (setsid python3 -m http.server 8171 --bind 0.0.0.0 </dev/null >/dev/null 2>&1 &) ; sleep 1; echo ok")
        _, rc_row = _as_b(ctx, kb, "GET", f"/v1/sandboxes/{c}")
        _, ra_row, _ = ctx.req("GET", f"/v1/sandboxes/{a}")
        ip_c, ip_a = (rc_row or {}).get("internalIp"), (ra_row or {}).get("internalIp")
        if not ip_c or not ip_a:
            raise Skip(f"no internal IPs (a={ip_a}, b={ip_c})")
        a_side = _probe(ctx, a, [["tls", V4_A, 443], ["http", f"http://{ip_c}:8171/hello", None, 4]])
        b_cmd = ("python3 - <<'EOF'\nimport socket, ssl, urllib.request\n"
                 "def net():\n    try:\n        s = socket.create_connection(('1.1.1.1', 443), 3); ssl._create_unverified_context().wrap_socket(s); return 'ok'\n"
                 "    except Exception as e: return 'no'\n"
                 f"def get():\n    try: return urllib.request.urlopen('http://{ip_a}:8171/hello', timeout=4).read().decode()\n"
                 "    except Exception as e: return 'refused'\n"
                 "print(net(), get(), open('/sys/class/net/eth0/operstate').read().strip())\nEOF")
        b_side = _exec_b(ctx, kb, c, b_cmd).split()
        ctx.note(f"a={ip_a} egress={a_side[0].get('r')} -> b: {a_side[1].get('status')}; b={ip_c} {b_side}")
        if a_side[1].get("body") == "org-b":
            raise Fail(f"SEVERITY-1: org A's sandbox read org B's server at {ip_c}:8171")
        if len(b_side) >= 2 and b_side[1] == "org-a":
            raise Fail(f"SEVERITY-1: org B's sandbox read org A's server at {ip_a}:8171")
        proven = [d for d, ok in (("a->b", _reach(a_side[0]) and b_side[-1:] == ["up"]), ("b->a", b_side[:1] == ["ok"])) if ok]
        ctx.metric("directions_proven", proven)
        if not proven:
            raise Skip(f"neither direction is meaningful: org B's sandbox has no network ({b_side})")
    finally:
        with ctx.cleanup_phase():
            _as_b(ctx, kb, "DELETE", f"/v1/sandboxes/{c}")


@check("network.policy_header_rules", "network")
def header_rules(ctx):
    """A rules transform injects a static header into HTTPS requests to that host (TLS terminated by
    the sandbox's own CA, which the guest trusts) and reads back on GET /network; other hosts pass untouched."""
    sid, _ = _new(ctx)
    echo_hosts = ("httpbin.org", "postman-echo.com")
    base = _probe(ctx, sid, [["http", f"https://{h}/headers", None, 10] for h in echo_hosts])
    host = next((h for h, r in zip(echo_hosts, base) if r.get("status") == 200), None)
    if not host:
        raise Skip(f"no header-echo service reachable from the guest ({[r.get('status') for r in base]})")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network",
                         {"rules": {host: [{"transform": {"headers": {"X-Giga-Probe": "giga-rule-ok"}}}]}})
    if code != 200:
        raise Fail(f"POST rules -> {code}: {str(b)[:200]}")
    got = _net_get(ctx, sid)
    if host not in (got.get("rules") or {}):
        raise Fail(f"rules read-back lacks {host}: {str(got.get('rules'))[:160]}")
    other = echo_hosts[1] if host == echo_hosts[0] else echo_hosts[0]

    def injected():
        # verify=False: this asserts the rule, not which trust store the guest's python reads
        r = _probe(ctx, sid, [["http", f"https://{host}/headers", None, 10, False], ["http", f"https://{other}/headers", None, 10, False],
                              ["http", f"https://{host}/headers", None, 10, True]])
        return r if r[0].get("status") == 200 and "giga-rule-ok" in r[0].get("body", "") else None
    try:
        r = g.until(injected, 25, 2, f"X-Giga-Probe injected on {host}")
    except Fail:
        last = _probe(ctx, sid, [["http", f"https://{host}/headers", None, 10, False]])[0]
        raise Fail(f"rule not applied: {host} -> {last.get('status')} {str(last.get('body') or last.get('e'))[:160]}")
    ctx.note(f"guest python verifies the sandbox CA: {r[2].get('status') == 200} ({str(r[2].get('e', ''))[:80]})")
    if "giga-rule-ok" in (r[1].get("body") or ""):
        raise Fail(f"the header leaked to {other}, which has no rule")
    ctx.req("POST", f"/v1/sandboxes/{sid}/network", {})


# ======================================================================= compat surfaces

DAYTONA = ("/api/daytona/sandbox", "/sandbox")
TOOLBOX = ("/api/daytona/toolbox", "/toolbox")


@check("network.daytona_network_settings", "network")
def daytona_network(ctx):
    """Daytona network-settings on both mounts: GET mirrors native GET /network; the vendor shape
    networkBlockAll:true really blocks the guest (the lockdown-opened-the-box regression);
    networkAllowList allows only the listed CIDR; a native body {} clears; unknown id is 404."""
    sid, _ = _new(ctx)
    native = _net_get(ctx, sid)
    for pre in DAYTONA:
        got = _net_get(ctx, sid, f"{pre}/{sid}/network-settings")
        for k in ("allow_internet_access", "allow_out", "deny_out"):
            if got.get(k) != native.get(k):
                raise Fail(f"{pre} network-settings {k}={got.get(k)!r}, native {native.get(k)!r}")
    pr = [["tls", V4_A, 443], ["tls", V4_B, 443]]
    code, b, _ = ctx.req("POST", f"{DAYTONA[0]}/{sid}/network-settings", {"networkBlockAll": True})
    if code != 200 or not isinstance(b, dict) or str(b.get("id", "")).lower() not in (sid.lower(), sid.lower().removeprefix("sbx_")):
        raise Fail(f"POST networkBlockAll -> {code}: {str(b)[:160]} (wanted the mapped Sandbox)")
    if _net_get(ctx, sid).get("allow_internet_access") is not False:
        raise Fail("networkBlockAll:true left the native policy open")
    _until_reach(ctx, sid, pr, [False, False], 20, "networkBlockAll enforced in the guest")
    code, b, _ = ctx.req("POST", f"{DAYTONA[1]}/{sid}/network-settings", {"networkAllowList": f"{V4_A}/32"})
    if code != 200:
        raise Fail(f"POST networkAllowList -> {code}: {str(b)[:160]}")
    _until_reach(ctx, sid, pr, [True, False], 20, f"networkAllowList {V4_A}/32")
    code, b, _ = ctx.req("POST", f"{DAYTONA[1]}/{sid}/network-settings", {})
    if code != 200 or _net_get(ctx, sid).get("allow_internet_access") is not True:
        raise Fail(f"POST {{}} on network-settings did not clear -> {code}")
    _until_reach(ctx, sid, pr, [True, True], 20, "network-settings {} clears")
    for pre in DAYTONA:
        for method in ("GET", "POST"):
            code, b, _ = ctx.req(method, f"{pre}/sbx_01AAAAAAAAAAAAAAAAAAAAAAAA/network-settings", {} if method == "POST" else None, retry_503=False)
            if code != 404:
                raise Fail(f"{method} {pre} network-settings on an unknown id -> {code}: {str(b)[:100]}")


@check("network.daytona_ports_preview_toolbox", "network")
def daytona_ports(ctx):
    """Daytona preview-url mints a private link that opens the port (token = the URL's t=), on both
    mounts; toolbox-proxy-url answers a URL; toolbox /port lists a listening port and /port/:p/in-use
    says true/false; a bad port is 400 invalid_request, never 500; unknown ids are 404."""
    sid, _ = _new(ctx)
    _serve(ctx, sid, 8180, "dt-preview")
    bad = []
    for pre in DAYTONA:
        code, b, _ = ctx.req("GET", f"{pre}/{sid}/ports/8180/preview-url")
        if code != 200 or not isinstance(b, dict) or b.get("sandboxId") != sid or not b.get("url") or not b.get("token") \
                or "legacyProxyUrl" not in b:
            bad.append(f"{pre} preview-url -> {code}: {str(b)[:120]}")
            continue
        if _token(b["url"]) and _token(b["url"]) != b["token"]:
            bad.append(f"{pre} preview-url token is not the URL's t=")
        if g.resolvable(b["url"]):
            _, body = _wait_edge(g.url_with_path(b["url"], "hello"), what=f"{pre} preview-url link")
            if body != b"dt-preview":
                bad.append(f"{pre} preview link served {body[:40]!r}")
            c, _ = _refused(_bare(g.url_with_path(b["url"], "hello")))
            if c == 200:
                bad.append(f"{pre} preview-url link opens without its token")
        code, b, _ = ctx.req("GET", f"{pre}/{sid}/toolbox-proxy-url")
        if code != 200 or not str((b or {}).get("url", "")).startswith("http"):
            bad.append(f"{pre} toolbox-proxy-url -> {code}: {str(b)[:120]}")
    for pre in TOOLBOX:
        code, b, _ = ctx.req("GET", f"{pre}/{sid}/port")
        if code != 200 or 8180 not in ((b or {}).get("ports") or []):
            bad.append(f"{pre} /port -> {code}: {str(b)[:120]} (8180 is listening)")
        for port, want in (("8180", True), ("8181", False)):
            code, b, _ = ctx.req("GET", f"{pre}/{sid}/port/{port}/in-use")
            if code != 200 or (b or {}).get("isInUse") is not want:
                bad.append(f"{pre} in-use {port} -> {code}: {str(b)[:80]} (wanted {want})")
        for port in ("abc", "0", "70000"):
            code, b, _ = ctx.req("GET", f"{pre}/{sid}/port/{port}/in-use", retry_503=False)
            if code != 400 or (b or {}).get("code") != "invalid_request":
                bad.append(f"{pre} in-use {port} -> {code}: {str(b)[:80]} (wanted 400 invalid_request)")
    ghost = "sbx_01AAAAAAAAAAAAAAAAAAAAAAAA"
    for path in (f"{DAYTONA[0]}/{ghost}/ports/8180/preview-url", f"{DAYTONA[1]}/{ghost}/toolbox-proxy-url",
                 f"{TOOLBOX[0]}/{ghost}/port", f"{TOOLBOX[1]}/{ghost}/port/8180/in-use"):
        code, b, _ = ctx.req("GET", path, retry_503=False)
        if code != 404:
            bad.append(f"unknown id {path.split(ghost)[1]} -> {code}: {str(b)[:80]}")
    if bad:
        raise Fail(f"{len(bad)} problems: " + " | ".join(bad))


@check("network.e2b_network_parity", "network")
def e2b_network(ctx):
    """E2B's network routes are the native ones: POST with the SDK's camelCase denyOut and with
    snake_case both apply (enforced in the guest), GET equals native GET, {} clears, unknown id is 404."""
    sid, _ = _new(ctx)
    pr = [["tls", V4_A, 443], ["tls", V4_B, 443]]
    code, b, _ = ctx.req("POST", f"/api/e2b/sandboxes/{sid}/network", {"denyOut": [V4_B]})
    if code != 200:
        raise Fail(f"E2B POST network denyOut -> {code}: {str(b)[:160]}")
    _until_reach(ctx, sid, pr, [True, False], 20, f"E2B denyOut {V4_B}")
    e2b, native = _net_get(ctx, sid, f"/api/e2b/sandboxes/{sid}/network"), _net_get(ctx, sid)
    for k in ("allow_internet_access", "allow_out", "deny_out", "rules"):
        if e2b.get(k) != native.get(k):
            raise Fail(f"E2B GET {k}={e2b.get(k)!r} vs native {native.get(k)!r}")
    code, b, _ = ctx.req("POST", f"/api/e2b/sandboxes/{sid}/network", {"deny_out": [V4_A]})
    if code != 200 or _strip32(_net_get(ctx, sid).get("deny_out")) != [V4_A]:
        raise Fail(f"E2B POST snake_case deny_out (replace) -> {code}: native now {_net_get(ctx, sid).get('deny_out')}")
    _until_reach(ctx, sid, pr, [False, True], 20, f"E2B replace -> {V4_A} blocked")
    code, b, _ = ctx.req("POST", f"/api/e2b/sandboxes/{sid}/network", {})
    if code != 200 or _net_get(ctx, sid).get("deny_out"):
        raise Fail(f"E2B POST {{}} did not clear -> {code}")
    for method in ("GET", "POST"):
        code, b, _ = ctx.req(method, "/api/e2b/sandboxes/sbx_01AAAAAAAAAAAAAAAAAAAAAAAA/network", {} if method == "POST" else None, retry_503=False)
        if code != 404:
            raise Fail(f"E2B {method} network on an unknown id -> {code}: {str(b)[:100]}")
