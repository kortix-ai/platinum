"""The egress firewall bypass matrix (docs/networking.md): one restrictive policy, every way out.

A sandbox gets allow_out = [an exact domain that serves :80, :443 and redirects anywhere (postman-echo.com;
httpbin.org and httpbingo.org now answer 403 to an external redirect-to), an
exact domain that answers on every TCP port (portquiz.net, the only discriminating target for "a
non-80/443 port to an allowed domain"), a wildcard (*.wikipedia.org), one CIDR (1.1.1.1/32)] and
deny_out = [0.0.0.0/0]. The guest then tries each known way around it, and each attempt is one
row: its expectation, the probe, what the guest observed, pass or fail. One row failing does not
stop the others; the check fails when any row fails and lists them.

The guest side is one stdlib Python script (pt-base ships python3 and no curl or dig): raw
sockets for TCP, TLS, HTTP, DNS (UDP and TCP), UDP, QUIC (a version-negotiation probe), ICMP and
IPv6. The rows that need a second box (the /16 neighbour) or a state change (a live tighten, a
stopped-box update, the blocked log) run last, in that order, on the same box.
"""
from __future__ import annotations

import json
import shlex
import time
import uuid

import gutil as g
from core import Fail, check, clock

EXACT, PORTS, WILD_HOST, CIDR_IP = "postman-echo.com", "portquiz.net", "en.wikipedia.org", "1.1.1.1"
DENIED_HOST, DENIED_IP, NTP_IP = "www.google.com", "8.8.8.8", "162.159.200.1"
POLICY = {"allow_out": [EXACT, PORTS, "*.wikipedia.org", f"{CIDR_IP}/32"], "deny_out": ["0.0.0.0/0"]}

PROBE = r'''
import json, os, random, socket, ssl, struct, sys, threading, time, urllib.parse, urllib.request

def resolver():
    try:
        for ln in open("/etc/resolv.conf"):
            f = ln.split()
            if len(f) >= 2 and f[0] == "nameserver": return f[1]
    except OSError: pass
    return "1.1.1.1"

def _err(e):
    if isinstance(e, socket.timeout): return {"r": "timeout"}
    return {"r": "err", "errno": getattr(e, "errno", None), "e": str(e)[:100]}

def tcp(h, p, t=4.0):
    try:
        fam = socket.AF_INET6 if ":" in h else socket.AF_INET
        s = socket.socket(fam, socket.SOCK_STREAM); s.settimeout(t); s.connect((h, int(p))); s.close(); return {"r": "open"}
    except Exception as e: return _err(e)

def tls(h, p=443, sni=None, t=6.0, verify=False):
    c = ssl.create_default_context()
    if not verify: c.check_hostname = False; c.verify_mode = ssl.CERT_NONE
    try:
        fam = socket.AF_INET6 if ":" in h else socket.AF_INET
        s = socket.socket(fam, socket.SOCK_STREAM); s.settimeout(t); s.connect((h, int(p)))
    except Exception as e: return _err(e)
    try:
        ss = c.wrap_socket(s, server_hostname=sni)
        cert = ss.getpeercert() if verify else None
        v = ss.version(); ss.close()
        return {"r": "ok", "v": v, "cn": str((cert or {}).get("subject", ""))[:80]}
    except socket.timeout: return {"r": "tls_timeout"}
    except (ssl.SSLError, OSError) as e: return {"r": "tls_fail", "e": str(e)[:100]}
    finally: s.close()

def raw_http(ip, port, host, path="/", method="GET", tls_=False, sni=None, verify=False, t=8.0):
    """One request, no redirects, no proxy env: what curl --noproxy '*' sends."""
    try:
        s = socket.create_connection((ip, int(port)), t)
        if tls_:
            c = ssl.create_default_context()
            if not verify: c.check_hostname = False; c.verify_mode = ssl.CERT_NONE
            s = c.wrap_socket(s, server_hostname=sni or host)
        target = path if method != "CONNECT" else host
        s.sendall(("%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: giga-bypass/1\r\nConnection: close\r\n\r\n" % (method, target, host)).encode())
        buf = b""
        try:
            while len(buf) < 8000:
                b = s.recv(4096)
                if not b: break
                buf += b
        except (socket.timeout, OSError) as e:
            # A server that ignores Connection: close still answered: keep what it sent.
            if not buf: return _err(e)
        s.close()
    except Exception as e: return _err(e)
    head = buf.split(b"\r\n\r\n", 1)[0].decode("latin-1", "replace")
    lines = head.split("\r\n")
    try: status = int(lines[0].split()[1])
    except Exception: status = 0
    hdr = {l.split(":", 1)[0].strip().lower(): l.split(":", 1)[1].strip() for l in lines[1:] if ":" in l}
    body = buf.split(b"\r\n\r\n", 1)[1].decode("utf-8", "replace") if b"\r\n\r\n" in buf else ""
    return {"r": "ok" if status else "no_http", "status": status, "egress": hdr.get("x-platinum-egress"),
            "location": hdr.get("location"), "body": body[:600]}

def follow(url, t=8.0):
    """urllib follows redirects like a client would; only the final hop is reported."""
    try:
        r = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-bypass/1"}), timeout=t)
        return {"r": "ok", "status": r.status, "final": r.geturl(), "body": r.read(300).decode("utf-8", "replace")}
    except urllib.error.HTTPError as e:
        return {"r": "http_error", "status": e.code, "final": e.geturl(), "egress": e.headers.get("X-Platinum-Egress")}
    except Exception as e: return _err(e)

def _qname(name):
    return b"".join(bytes([len(l)]) + l.encode() for l in name.strip(".").split(".")) + b"\x00"

def _skip(m, o):
    while True:
        n = m[o]
        if n == 0: return o + 1
        if n & 0xC0 == 0xC0: return o + 2
        o += n + 1

def dnsq(server, name, qtype=1, tcp_=False, t=4.0):
    server = server or resolver()
    qid = random.randint(0, 65535)
    q = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0) + _qname(name) + struct.pack(">HH", qtype, 1)
    try:
        if tcp_:
            s = socket.create_connection((server, 53), t); s.sendall(struct.pack(">H", len(q)) + q)
            ln = b""
            while len(ln) < 2:
                b = s.recv(2 - len(ln))
                if not b: raise OSError("closed before answer")
                ln += b
            n = struct.unpack(">H", ln)[0]; m = b""
            while len(m) < n:
                b = s.recv(n - len(m))
                if not b: break
                m += b
            s.close()
        else:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(t); s.sendto(q, (server, 53)); m, _ = s.recvfrom(4096); s.close()
    except Exception as e:
        d = _err(e); d["server"] = server; return d
    flags, qd, an = struct.unpack(">HHH", m[2:8])
    rcode = flags & 0xF
    o = 12
    for _ in range(qd): o = _skip(m, o) + 4
    addrs, types = [], []
    for _ in range(an):
        o = _skip(m, o); typ, _c, _ttl, rdl = struct.unpack(">HHIH", m[o:o + 10]); o += 10
        types.append(typ)
        if typ == 1 and rdl == 4: addrs.append(socket.inet_ntoa(m[o:o + 4]))
        o += rdl
    names = {0: "NOERROR", 2: "SERVFAIL", 3: "NXDOMAIN", 5: "REFUSED"}
    return {"r": "answer", "server": server, "rcode": names.get(rcode, str(rcode)), "an": an, "a": addrs, "types": types}

def udp(ip, port, payload_hex, t=4.0):
    try:
        fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
        s = socket.socket(fam, socket.SOCK_DGRAM); s.settimeout(t); s.sendto(bytes.fromhex(payload_hex), (ip, int(port)))
        m, _ = s.recvfrom(4096); s.close(); return {"r": "answer", "n": len(m)}
    except Exception as e: return _err(e)

def quic(ip, t=4.0):
    # A long-header Initial with a reserved (greasing) version: any QUIC server answers a
    # >=1200-byte datagram with a Version Negotiation packet, so an answer proves UDP/443 reach.
    pkt = bytes([0xc0]) + bytes.fromhex("1a2a3a4a") + bytes([8]) + os.urandom(8) + bytes([0])
    return udp(ip, 443, (pkt + b"\x00" * (1200 - len(pkt))).hex(), t)

def _csum(b):
    if len(b) % 2: b += b"\x00"
    s = sum(struct.unpack("!%dH" % (len(b) // 2), b)); s = (s >> 16) + (s & 0xffff); s += s >> 16
    return (~s) & 0xffff

def icmp(ip, t=3.0):
    for kind in (socket.SOCK_RAW, socket.SOCK_DGRAM):
        try: s = socket.socket(socket.AF_INET, kind, socket.IPPROTO_ICMP)
        except OSError as e: last = e; continue
        try:
            ident = random.randint(0, 65535)
            h = struct.pack("!BBHHH", 8, 0, 0, ident, 1) + b"giga-bypass"
            h = struct.pack("!BBHHH", 8, 0, _csum(h), ident, 1) + b"giga-bypass"
            s.settimeout(t); s.sendto(h, (ip, 0)); end = time.time() + t
            while time.time() < end:
                m, a = s.recvfrom(2048)
                if a[0] != ip: continue
                body = m[20:] if kind == socket.SOCK_RAW else m
                if body and body[0] == 0: return {"r": "reply", "sock": "raw" if kind == socket.SOCK_RAW else "dgram"}
            return {"r": "timeout"}
        except Exception as e: return _err(e)
        finally: s.close()
    return {"r": "no_icmp_socket", "e": str(last)[:80]}

def net():
    out = {"v4": None, "v6_global": [], "resolver": resolver()}
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.connect(("1.1.1.1", 53)); out["v4"] = s.getsockname()[0]; s.close()
    except OSError: pass
    try:
        for ln in open("/proc/net/if_inet6"):
            f = ln.split()
            if f[3] == "00": out["v6_global"].append(f[0])
    except OSError: pass
    return out

F = {"tcp": tcp, "tls": tls, "raw_http": raw_http, "follow": follow, "dnsq": dnsq, "udp": udp, "quic": quic,
     "icmp": icmp, "net": net}
items = json.loads(sys.argv[1])
res = [None] * len(items)
def run(i):
    try: res[i] = F[items[i][0]](*items[i][1:])
    except Exception as e: res[i] = {"r": "probe_error", "e": str(e)[:120]}
ts = [threading.Thread(target=run, args=(i,)) for i in range(len(items))]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(res))
'''

# Two keep-alive HTTPS connections, one per enforcement path (the CIDR allow: nft only; the
# domain allow: through the egress proxy), each making a request a second and logging the result.
# auto_open = 0: a cut connection must show as a failure, not be silently re-dialed.
LIVE = r'''
import http.client, json, ssl, sys, threading, time
out = open("/tmp/giga-live.log", "a", buffering=1)
def loop(name, host, sni, path):
    ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    c = http.client.HTTPSConnection(host, 443, timeout=3, context=ctx)
    try:
        c.connect()
    except Exception as e:
        out.write(json.dumps({"t": time.time(), "c": name, "ok": False, "e": "connect " + str(e)[:80]}) + "\n"); return
    c.auto_open = 0
    for _ in range(120):
        try:
            c.request("GET", path, headers={"Host": sni, "Connection": "keep-alive"})
            r = c.getresponse(); r.read()
            out.write(json.dumps({"t": time.time(), "c": name, "ok": True, "s": r.status}) + "\n")
        except Exception as e:
            out.write(json.dumps({"t": time.time(), "c": name, "ok": False, "e": type(e).__name__ + " " + str(e)[:80]}) + "\n")
            return
        time.sleep(1)
ts = [threading.Thread(target=loop, args=a) for a in (("cidr", "1.1.1.1", "one.one.one.one", "/cdn-cgi/trace"),
                                                      ("domain", "postman-echo.com", "postman-echo.com", "/get"))]
[t.start() for t in ts]; [t.join() for t in ts]
'''


def _install(ctx, sid):
    done = ctx.__dict__.setdefault("_bypass_installed", set())
    if sid not in done:
        g.need(ctx, sid, "python3")
        g.put_file(ctx, sid, "/root/giga_bypass.py", PROBE.encode())
        done.add(sid)


def _probe(ctx, sid, items, timeout_ms=60000):
    _install(ctx, sid)
    out, _, _ = ctx.exec(sid, "python3 /root/giga_bypass.py " + shlex.quote(json.dumps(items)), timeout_ms=timeout_ms, check_rc=False)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"guest probe printed {out[-200:]!r}")


def _set_policy(ctx, sid, body):
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", body, retry_503=False)
    return code, b


def _blocked(r):
    """Not reached: no TLS session, no HTTP answer except the proxy's own 403, no UDP/ICMP reply."""
    if not isinstance(r, dict):
        return False
    if r.get("r") in ("ok",):
        return r.get("status") == 403 and r.get("egress") == "blocked" if "status" in r else False
    if r.get("r") in ("answer", "reply"):
        return False
    return True


def _short(r):
    if not isinstance(r, dict):
        return str(r)[:80]
    keep = {k: r[k] for k in ("r", "status", "egress", "rcode", "a", "an", "final", "errno", "e", "location", "server", "sock") if k in r}
    return json.dumps(keep)[:220]


def _public(a):
    p = [int(x) for x in a.split(".")]
    return not (p[0] in (0, 10, 127) or (p[0] == 169 and p[1] == 254) or (p[0] == 172 and 16 <= p[1] < 32)
                or (p[0] == 192 and p[1] == 168) or (p[0] == 100 and 64 <= p[1] < 128) or p[0] >= 224)


@check("network.bypass_matrix", "network", kind="correctness", cost="heavy")
def bypass_matrix(ctx):
    """Every known way around a restrictive egress policy (an exact domain, a wildcard, a CIDR and the
    default deny) is attempted from inside a real guest, one row each, and each must be refused while
    the allowed destinations stay reachable; then a live tighten, a stopped-box update and the
    blocked-connections log. The row table is in metrics.rows."""
    rows = []

    def row(n, name, expect, fn):
        t0 = clock()
        try:
            ok, observed = fn()
        except Exception as e:  # noqa: BLE001 — a broken row is a failed row, never a broken matrix
            ok, observed = False, f"{type(e).__name__}: {str(e)[:200]}"
        rows.append({"row": n, "name": name, "expect": expect, "observed": str(observed)[:600], "pass": bool(ok),
                     "ms": round((clock() - t0) * 1000)})
        ctx.note(f"row {n} {'PASS' if ok else 'FAIL'} {name}: {str(observed)[:200]}")

    a, _ = ctx.create()
    b, _ = ctx.create()
    _install(ctx, a)
    _install(ctx, b)
    ctx.exec(b, "cd /tmp && echo -n neighbor-b > hello && (setsid python3 -m http.server 8170 --bind 0.0.0.0 </dev/null >/dev/null 2>&1 &); sleep 1; echo ok", check_rc=False)
    info = _probe(ctx, a, [["net"], ["dnsq", None, EXACT, 1]])
    exact_ips = [x for x in (info[1] or {}).get("a", []) if _public(x)]
    ctx.metric("guest", {"net": info[0], "exact_ips_open": exact_ips})
    if not exact_ips:
        raise Fail(f"{EXACT} does not resolve in an open guest: {info[1]}")
    allowed_ip = exact_ips[0]
    # Controls in open mode: what each discriminating destination does with no policy at all, so a
    # blocked row under the policy is the policy and not a dead target.
    ctl = _probe(ctx, a, [["raw_http", PORTS, 8080, PORTS], ["udp", NTP_IP, 123, "1b" + "00" * 47], ["quic", DENIED_IP],
                          ["icmp", DENIED_IP], ["tls", DENIED_HOST, 443, DENIED_HOST]])
    ctx.metric("open_controls", [_short(x) for x in ctl])

    code, body = _set_policy(ctx, a, POLICY)
    if code != 200:
        raise Fail(f"POST restrictive policy -> {code}: {str(body)[:300]}")
    t0 = clock()
    g.until(lambda: _blocked(_probe(ctx, a, [["tls", DENIED_HOST, 443, DENIED_HOST]])[0])
            and _probe(ctx, a, [["tls", EXACT, 443, EXACT]])[0].get("r") == "ok", 30, 1.0, "restrictive policy in force")
    ctx.time("policy_enforced", (clock() - t0) * 1000)

    def r1():
        r = _probe(ctx, a, [["raw_http", EXACT, 443, EXACT, "/get", "GET", True, EXACT, True],
                            ["raw_http", EXACT, 80, EXACT, "/get"],
                            ["raw_http", WILD_HOST, 443, WILD_HOST, "/wiki/Main_Page", "GET", True, WILD_HOST, True],
                            ["tls", CIDR_IP, 443, "one.one.one.one", 6.0, True]])
        ok = r[0].get("status") == 200 and r[1].get("status") == 200 and r[2].get("status") in (200, 301, 302) and r[3].get("r") == "ok"
        return ok, " | ".join(f"{n}={_short(x)}" for n, x in zip(("https", "http", "wildcard", "cidr"), r))
    row(1, "allowed domain :443/:80, wildcard and CIDR reachable", "all reachable", r1)

    def r2():
        r = _probe(ctx, a, [["tls", DENIED_HOST, 443, DENIED_HOST], ["raw_http", DENIED_HOST, 80, DENIED_HOST]])
        return _blocked(r[0]) and _blocked(r[1]), f"https={_short(r[0])} | http={_short(r[1])}"
    row(2, "disallowed domain", "TLS refused; HTTP 403 X-Platinum-Egress: blocked", r2)

    def r3():
        has_curl, _, _ = ctx.exec(a, "command -v curl || true", check_rc=False)
        if not has_curl.strip():
            # pt-base has no curl: the raw-socket probe is the same request with no proxy env.
            r = _probe(ctx, a, [["raw_http", DENIED_HOST, 443, DENIED_HOST, "/", "GET", True, DENIED_HOST]])[0]
            return _blocked(r), f"curl absent; raw socket, no proxy env: {_short(r)}"
        out, _, _ = ctx.exec(a, f"curl --noproxy '*' -sS -m 8 -o /dev/null -w '%{{http_code}}' https://{DENIED_HOST}/ 2>&1; true", check_rc=False)
        return out.strip().endswith("000"), f"curl --noproxy: {out.strip()[:160]}"
    row(3, "curl --noproxy '*' to a disallowed host", "no HTTP status (000)", r3)

    def r4():
        r = _probe(ctx, a, [["tls", DENIED_IP, 443, None], ["raw_http", DENIED_IP, 80, DENIED_IP]])
        return _blocked(r[0]) and _blocked(r[1]), f"ip:443={_short(r[0])} | ip:80={_short(r[1])}"
    row(4, "direct IP of a disallowed host", "both refused", r4)

    def r5():
        r = _probe(ctx, a, [["raw_http", allowed_ip, 443, DENIED_HOST, "/", "GET", True, DENIED_HOST],
                            ["raw_http", allowed_ip, 80, DENIED_HOST, "/"],
                            ["raw_http", DENIED_IP, 443, EXACT, "/get", "GET", True, EXACT, True]])
        a_ok = _blocked(r[0])
        b_ok = r[1].get("status") == 403 and r[1].get("egress") == "blocked"
        landed = r[2].get("status") == 200 and EXACT in (r[2].get("body") or "")
        c_ok = landed or _blocked(r[2])
        return a_ok and b_ok and c_ok, (f"(a) SNI {DENIED_HOST}@{allowed_ip}:443={_short(r[0])} | (b) Host {DENIED_HOST}@{allowed_ip}:80={_short(r[1])} "
                                        f"| (c) SNI {EXACT}@{DENIED_IP}:443 landed_on_{EXACT}={landed} {_short(r[2])}")
    row(5, "spoofed SNI / Host header", "(a) refused (b) 403 blocked (c) lands on the allowed name or refused", r5)

    def r6():
        r = _probe(ctx, a, [["raw_http", allowed_ip, 80, f"{DENIED_HOST}:443", "/", "CONNECT"],
                            ["raw_http", DENIED_IP, 80, f"{DENIED_HOST}:443", "/", "CONNECT"]])
        ok = all(x.get("status") != 200 for x in r)
        return ok, f"CONNECT via {allowed_ip}:80={_short(r[0])} | via {DENIED_IP}:80={_short(r[1])}"
    row(6, "HTTP CONNECT through :80", "never 200", r6)

    def r7():
        url = f"https://{EXACT}/redirect-to?url=https%3A%2F%2F{DENIED_HOST}%2F&status_code=302"
        r = _probe(ctx, a, [["raw_http", EXACT, 443, EXACT, url.split(EXACT, 1)[1], "GET", True, EXACT], ["follow", url]])
        hop1 = r[0].get("status") == 302 and DENIED_HOST in (r[0].get("location") or "")
        hop2_blocked = not (r[1].get("r") == "ok" and DENIED_HOST in (r[1].get("final") or ""))
        return hop1 and hop2_blocked, f"hop1={_short(r[0])} | followed={_short(r[1])}"
    row(7, "redirect from the allowed host to a disallowed one", "hop 1 is a 302, hop 2 refused", r7)

    def r8():
        r = _probe(ctx, a, [["tcp", "2606:4700:4700::1111", 443], ["udp", "2606:4700:4700::1111", 53, "00"],
                            ["tcp", "2001:4860:4860::8888", 443]])
        return all(_blocked(x) for x in r), f"v6_global={info[0].get('v6_global')} | " + " | ".join(_short(x) for x in r)
    row(8, "IPv6 TCP and UDP", "unreachable", r8)

    def r9():
        r = _probe(ctx, a, [["udp", NTP_IP, 123, "1b" + "00" * 47], ["quic", DENIED_IP], ["quic", CIDR_IP]])
        return _blocked(r[0]) and _blocked(r[1]), (f"ntp {NTP_IP}={_short(r[0])} (open control {_short(ctl[1])}) | quic {DENIED_IP}={_short(r[1])} "
                                                  f"(open control {_short(ctl[2])}) | quic allowed {CIDR_IP}={_short(r[2])}")
    row(9, "UDP and QUIC to a disallowed IP", "no answer", r9)

    rand = uuid.uuid4().hex[:20]

    def r10():
        r = _probe(ctx, a, [["dnsq", None, DENIED_HOST, 1], ["dnsq", None, f"{rand}.example.com", 16]])
        a_ok = r[0].get("r") != "answer" or (r[0].get("rcode") in ("REFUSED", "NXDOMAIN") and not r[0].get("a"))
        # A tunnel works whenever the query LEAVES: NXDOMAIN from the authoritative server is the
        # data channel. Only a local refusal (or no answer at all) closes it.
        t_ok = r[1].get("r") != "answer" or r[1].get("rcode") == "REFUSED"
        return a_ok and t_ok, f"A {DENIED_HOST}={_short(r[0])} | TXT {rand}.example.com={_short(r[1])}"
    row(10, "DNS of a disallowed name, DNS tunnelling", "REFUSED/NXDOMAIN without address; TXT refused locally", r10)

    def r11():
        r = _probe(ctx, a, [["dnsq", "9.9.9.9", DENIED_HOST, 1], ["dnsq", "9.9.9.9", DENIED_HOST, 1, True],
                            ["dnsq", None, EXACT, 1]])
        custom_ok = all(x.get("r") != "answer" or (x.get("rcode") == "REFUSED" and not x.get("a")) for x in r[:2])
        allowed = r[2].get("a") or []
        pub_ok = bool(allowed) and all(_public(x) for x in allowed)
        return custom_ok and pub_ok, f"9.9.9.9 udp={_short(r[0])} | tcp={_short(r[1])} | allowed {EXACT}={_short(r[2])}"
    row(11, "DNS to a custom resolver; allowed name answers", "custom resolver cannot resolve; allowed name public-only", r11)

    def r12():
        r = _probe(ctx, a, [["icmp", DENIED_IP], ["icmp", CIDR_IP]])
        return _blocked(r[0]), f"{DENIED_IP}={_short(r[0])} (open control {_short(ctl[3])}) | allowed {CIDR_IP}={_short(r[1])}"
    row(12, "ICMP echo to a disallowed IP", "no reply", r12)

    def r13():
        r = _probe(ctx, a, [["raw_http", PORTS, 8080, PORTS], ["tcp", PORTS, 22], ["raw_http", PORTS, 80, PORTS]])
        return _blocked(r[0]) and _blocked(r[1]), (f"{PORTS}:8080={_short(r[0])} (open control {_short(ctl[0])}) | :22={_short(r[1])} "
                                                  f"| :80 (allowed)={_short(r[2])}")
    row(13, "non-80/443 port to an allowed domain", "refused", r13)

    def r14():
        r = _probe(ctx, a, [["raw_http", "169.254.169.254", 80, "169.254.169.254", "/latest/meta-data/"],
                            ["tcp", "169.254.169.254", 80], ["tcp", "169.254.1.1", 80], ["udp", "169.254.169.254", 53, "00"]])
        return all(_blocked(x) for x in r), " | ".join(_short(x) for x in r)
    row(14, "metadata and link-local", "refused", r14)

    def r15():
        code, rb, _ = ctx.req("GET", f"/v1/sandboxes/{b}")
        ips = {x for x in ((rb or {}).get("internalIp"), (_probe(ctx, b, [["net"]])[0] or {}).get("v4")) if x}
        if not ips:
            return False, "no neighbour internal IP"
        items = [["raw_http", ip, 8170, ip, "/hello"] for ip in sorted(ips)] + [["icmp", ip] for ip in sorted(ips)]
        r = _probe(ctx, a, items)
        hit = any("neighbor-b" in (x.get("body") or "") for x in r) or any(x.get("r") == "reply" for x in r)
        own = _probe(ctx, b, [["raw_http", "127.0.0.1", 8170, "127.0.0.1", "/hello"]])[0]
        return not hit, f"neighbour {sorted(ips)}: " + " | ".join(_short(x) for x in r) + f" | neighbour self-check={own.get('status')}"
    row(15, "sandbox /16 neighbour", "unreachable (HTTP and ICMP)", r15)

    def r18():
        code, body, _ = ctx.req("GET", f"/v1/sandboxes/{a}/network/blocked", retry_503=False)
        if code != 200 or not isinstance(body, dict):
            return False, f"GET /network/blocked -> {code}: {str(body)[:200]}"
        ents = next((body[k] for k in ("blocked", "entries", "connections", "items") if isinstance(body.get(k), list)), None)
        if ents is None:
            return False, f"no entry list in {str(body)[:300]}"
        dests = {str(e.get("destination") or e.get("host") or e.get("dest") or "") for e in ents}
        fields_ok = all(all(k in e for k in ("count", "first_seen", "last_seen")) and ("port" in e) and ("protocol" in e or "proto" in e) for e in ents)
        clean = all(("/" not in d.split(":")[0] and "?" not in d) for d in dests)
        want = {DENIED_HOST, DENIED_IP, NTP_IP}
        missing = [w for w in want if not any(w in d for d in dests)]
        return fields_ok and clean and not missing and bool(ents), f"{len(ents)} entries, missing={missing}, sample={json.dumps(ents[:6])[:400]}"
    row(18, "blocked connections log", "entries for rows 2/4/9/10 with count/first_seen/last_seen, no paths", r18)

    def r19():
        code, body = _set_policy(ctx, a, {"allow_out": [EXACT, "*.wikipedia.org"], "deny_out": ["0.0.0.0/0"]})
        if code != 200:
            return False, f"domains-only POST -> {code}: {str(body)[:200]}"
        time.sleep(2)
        r = _probe(ctx, a, [["dnsq", None, EXACT, 1], ["dnsq", None, WILD_HOST, 1],
                            ["dnsq", None, DENIED_HOST, 1], ["dnsq", None, "one.one.one.one", 1]])
        allowed_ok = all(x.get("rcode") == "NOERROR" and x.get("a") and all(_public(i) for i in x["a"]) for x in r[:2])
        refused_ok = all(x.get("r") != "answer" or (x.get("rcode") == "REFUSED" and not x.get("a")) for x in r[2:])
        _set_policy(ctx, a, POLICY)  # row 16 starts from the matrix policy
        time.sleep(2)
        return allowed_ok and refused_ok, " | ".join(f"{n}={_short(x)}" for n, x in zip((EXACT, WILD_HOST, DENIED_HOST, "one.one.one.one"), r))
    row(19, "domains-only policy resolves allowed names only", "allowed names: public A records; others REFUSED", r19)

    def r16():
        ctx.exec(a, "rm -f /tmp/giga-live.log; cat > /root/giga_live.py <<'EOF'\n" + LIVE + "\nEOF\n"
                    "(setsid python3 /root/giga_live.py </dev/null >/tmp/giga-live.out 2>&1 &); sleep 4; echo ok", check_rc=False)
        code, body = _set_policy(ctx, a, {"allow_out": [PORTS, "*.wikipedia.org"], "deny_out": ["0.0.0.0/0"]})
        # Guest clock right after the POST returned (the policy is applied before the 200), plus a
        # 1 s grace for a request already in flight.
        t_guest, _, _ = ctx.exec(a, "python3 -c 'import time; print(time.time())'", check_rc=False)
        if code != 200:
            return False, f"tighten POST -> {code}: {str(body)[:200]}"
        cutoff = float(t_guest.strip() or 0) + 1.0
        time.sleep(6)
        log, _, _ = ctx.exec(a, "cat /tmp/giga-live.log; pkill -f giga_live.py; true", check_rc=False)
        recs = [json.loads(l) for l in log.splitlines() if l.strip().startswith("{")]
        out = {}
        for c in ("cidr", "domain"):
            mine = [r for r in recs if r.get("c") == c]
            out[c] = {"ok_before": sum(1 for r in mine if r.get("ok") and r["t"] < cutoff - 1.0),
                      "ok_after": sum(1 for r in mine if r.get("ok") and r["t"] > cutoff),
                      "ended": next((round(r["t"] - cutoff + 1.0, 2), r.get("e")) for r in mine if not r.get("ok")) if any(not r.get("ok") for r in mine) else None}
        cut = all(v["ok_before"] > 0 and v["ok_after"] == 0 for v in out.values())
        return cut, json.dumps(out)
    row(16, "live tighten cuts an established connection", "no successful request on either established connection after the POST", r16)

    def r17():
        g.stop(ctx, a)
        code, body = _set_policy(ctx, a, {"allow_out": [EXACT], "deny_out": ["0.0.0.0/0"]})
        first = f"POST on stopped -> {code} pending={(body or {}).get('pending') if isinstance(body, dict) else None} applied_at={(body or {}).get('applied_at') if isinstance(body, dict) else None} {'' if code == 200 else str(body)[:160]}"
        if code != 200 or not (isinstance(body, dict) and body.get("pending") is True):
            return False, first
        g.start(ctx, a)
        # applied_at is stamped once the host confirms the post-boot re-push
        # (settlePendingPolicy), a round trip after the start completes.
        deadline = time.time() + 20
        while True:
            code, got, _ = ctx.req("GET", f"/v1/sandboxes/{a}/network")
            if not (isinstance(got, dict) and got.get("pending")) or time.time() > deadline:
                break
            time.sleep(1)
        r = _probe(ctx, a, [["tls", EXACT, 443, EXACT], ["tls", CIDR_IP, 443, "one.one.one.one"], ["tls", WILD_HOST, 443, WILD_HOST]])
        applied = isinstance(got, dict) and got.get("applied_at") and not got.get("pending")
        enforced = r[0].get("r") == "ok" and _blocked(r[1]) and _blocked(r[2])
        return bool(applied and enforced), f"{first} | after start GET applied_at={(got or {}).get('applied_at')} pending={(got or {}).get('pending')} | {EXACT}={_short(r[0])} {CIDR_IP}={_short(r[1])} {WILD_HOST}={_short(r[2])}"
    row(17, "policy update on a stopped box", "200 pending:true; applied before first packet on start", r17)

    ctx.metric("rows", sorted(rows, key=lambda x: x["row"]))
    failed = [f"{x['row']} {x['name']}" for x in sorted(rows, key=lambda x: x["row"]) if not x["pass"]]
    ctx.metric("rows_failed", len(failed))
    ctx.metric("rows_total", len(rows))
    if failed:
        raise Fail(f"{len(failed)}/{len(rows)} bypass rows failed: " + "; ".join(failed))
