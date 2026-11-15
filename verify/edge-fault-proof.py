#!/usr/bin/env python3
"""Fault-inject a real host edge and prove every #3249 contingency layer answers.

kortix-ai/platinum#3249: on 2026-11-11 two prod edges hung every preview for 17 min.
#3278/#3279 added a derived route-hint key, a bounded DB lookup, a routed CP probe,
a user-traffic failure watch and a host watchdog. This drives two real faults on a
real CP and a real host edge and checks each layer's answer. First run: 2026-11-12
on the bench lane, every check PASS (results on #3249).

  A. The 2026-11-11 shape: the edge's database accepts a query and never answers.
     A1 an unhinted lookup is `503 route-lookup-unavailable` in under 2.5 s
     A2 the next one is shed by the breaker in under 0.2 s
     A3 every preview through the CP (signed hint) still serves 200
     A4 after the breaker window, still a fast 503 (no build-up)
     A5 once the database answers, the edge serves from a fresh pool (404 no-such-sandbox)
  B. The edge process hangs (SIGSTOP) with preview traffic in flight.
     B1 the watchdog restarts the edge within 120 s, no human
     B2 every preview serves 200 again
     B3 the CP records edge_preview_failing
     B4 the CP probe cordons the host (edge_unreachable) and lifts it (edge_reachable)
     B5 the host ends ready and uncordoned

It FREEZES AN EDGE. Never point it at prod: it refuses a CP URL on platinum.dev.
On the bench, run it only under the lane lock (nothing else may use the lane):
  lane-run edge-fault-proof --wait 3600 -- python3 verify/edge-fault-proof.py
It needs: an org API key and an admin token for that CP, SSH with sudo to its
hosts, and >= 3 preview sandboxes landing on one host (it creates 6, then deletes
them). Cleanup always runs: fake database stopped, edge running, sandboxes deleted.
Exit 0 only when every check passes.

Environment (defaults are the bench lane):
  PT_PROOF_CP              http://78.232.61.154:3000
  PT_PROOF_ORG_KEY_FILE    /etc/giga-pr/lane-org-01.key
  PT_PROOF_ADMIN_FILE      /etc/giga-pr/lane-admin.token
  PT_PROOF_HOST_KEY        /root/.ssh/lane_hosts_ed25519
  PT_PROOF_HOST_USER       ubuntu
"""
import concurrent.futures as cf
import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

CP = os.environ.get("PT_PROOF_CP", "http://78.232.61.154:3000").rstrip("/")
if "platinum.dev" in CP:
    raise SystemExit(f"refusing {CP}: this script freezes a host edge. Run it on the bench lane, never on prod.")
KEY = open(os.environ.get("PT_PROOF_ORG_KEY_FILE", "/etc/giga-pr/lane-org-01.key")).read().strip()
ADM = open(os.environ.get("PT_PROOF_ADMIN_FILE", "/etc/giga-pr/lane-admin.token")).read().strip()
HOSTKEY = os.environ.get("PT_PROOF_HOST_KEY", "/root/.ssh/lane_hosts_ed25519")
HOST_USER = os.environ.get("PT_PROOF_HOST_USER", "ubuntu")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURE = os.path.join(ROOT, "apps/edge/src/fakePostgres.fixture.ts")
RUNNER = os.path.join(ROOT, "verify/edge-fakepg.ts")
T0 = time.time()
RESULT = {}
CHECKS = []


def check(name, ok, detail):
    CHECKS.append((name, bool(ok), detail))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def verdict(r):
    """'503 1.505460 x-pt-edge-verdict: route-lookup-unavailable' -> (503, 1.505, 'route-lookup-unavailable')."""
    parts = r.split()
    try:
        return int(parts[0]), float(parts[1]), (r.split("x-pt-edge-verdict:")[1].strip() if "x-pt-edge-verdict:" in r else "")
    except (IndexError, ValueError):
        return 0, 99.0, ""


def log(*a):
    print(f"[{time.time() - T0:7.1f}s]", *a, flush=True)


def api(method, path, body=None, token=KEY, timeout=200):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(CP + path, data=data, method=method,
                                 headers={"authorization": f"Bearer {token}", "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw[:300]


def get(url, timeout=90):
    t = time.time()
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=timeout) as r:
            return r.status, r.read()[:200].decode("utf-8", "replace"), time.time() - t, dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:200].decode("utf-8", "replace"), time.time() - t, dict(e.headers)
    except Exception as e:  # timeout, reset
        return 0, repr(e)[:120], time.time() - t, {}


def ssh(user_host, key, cmd, timeout=120):
    p = subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
                        "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10", user_host, cmd],
                       capture_output=True, text=True, timeout=timeout)
    return (p.stdout + p.stderr).strip()


def host(ip, cmd, timeout=120):
    return ssh(f"{HOST_USER}@{ip}", HOSTKEY, cmd, timeout)


def hosts_by_id():
    _, hs = api("GET", "/internal/admin/hosts.json", token=ADM)
    out = {}
    for h in hs if isinstance(hs, list) else []:
        if isinstance(h, dict):
            h["public_ip"] = h.get("public_ip") or h.get("publicIp")
            out[h["id"]] = h
    return out


def host_of(sid):
    code, rows = api("GET", "/internal/admin/sandboxes.json?state=running&limit=500", token=ADM)
    rows = rows if isinstance(rows, list) else (rows or {}).get("sandboxes") or (rows or {}).get("rows") or []
    for r in rows:
        if r.get("id") == sid:
            return r.get("host_id") or r.get("hostId")
    return None


SERVE = ("mkdir -p /root/fp && echo fp-3249-{sid} > /root/fp/index.html && cd /root/fp && "
         "if command -v python3 >/dev/null 2>&1; then setsid python3 -m http.server 8080 --bind 0.0.0.0 </dev/null >/tmp/fp.log 2>&1 & "
         "elif command -v busybox >/dev/null 2>&1; then setsid busybox httpd -p 8080 -f -h /root/fp </dev/null >/tmp/fp.log 2>&1 & "
         "else echo NO_SERVER; fi; sleep 1; echo READY")


def make_box(i):
    body = {"template": "pt-base", "cpu": 1, "ram_mb": 1024, "disk_gb": 10, "wait": True,
            "metadata": {"fault_proof": "3249", "n": str(i)}}
    code, b = api("POST", "/v1/sandboxes", body, timeout=240)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        return None, f"create -> {code}: {str(b)[:160]}"
    sid = b["id"]
    for _ in range(60):
        c, s = api("GET", f"/v1/sandboxes/{sid}")
        if isinstance(s, dict) and s.get("state") == "running":
            break
        time.sleep(3)
    c, out = api("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": SERVE.format(sid=sid), "timeout_ms": 30000})
    if "NO_SERVER" in json.dumps(out):
        return sid, "no http server in guest"
    c, e = api("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8080, "public": True})
    url = (e or {}).get("url") if isinstance(e, dict) else None
    if not url:
        return sid, f"expose -> {c}: {str(e)[:160]}"
    return sid, url


def main(boxes, state):
    hs = hosts_by_id()
    for h in hs.values():
        log(f"host {h.get('public_ip')} id={h['id']} state={h.get('state')} edgeRouteSource={(h.get('metadata') or {}).get('edgeRouteSource')}")

    # ── sandboxes with a public preview, enough of them on one host ──
    with cf.ThreadPoolExecutor(6) as ex:
        made = list(ex.map(make_box, range(6)))
    by_host = {}
    for sid, url in made:
        if sid:
            boxes.append(sid)
        if sid and url and url.startswith("http"):
            hid = host_of(sid)
            by_host.setdefault(hid, []).append((sid, url))
        else:
            log(f"box {sid}: {url}")
    if not by_host or all(k is None for k in by_host):
        raise SystemExit(f"could not map sandboxes to hosts (admin sandboxes.json): {by_host}")
    hid, ours = max(((k, v) for k, v in by_host.items() if k), key=lambda kv: len(kv[1]))
    ip = hs[hid]["public_ip"]
    log(f"target host {ip} ({hid}) with {len(ours)} preview sandboxes; spread: " +
        ", ".join(f"{hs.get(k, {}).get('public_ip')}={len(v)}" for k, v in by_host.items()))
    if len(ours) < 3:
        raise SystemExit("fewer than 3 preview sandboxes on one host: the failure watch needs 3")
    urls = [u.rstrip("/") + "/index.html" for _, u in ours]
    for (sid, _), u in zip(ours, urls):
        for _ in range(30):
            st, body, dt, _ = get(u, 15)
            if st == 200 and "fp-3249" in body:
                break
            time.sleep(1)
        log(f"baseline {u.split('//')[1].split('.')[0]}: {st} {body.strip()[:40]} {dt*1000:.0f} ms")
    state["ip"] = ip
    bun = host(ip, "systemctl show -p ExecStart --value platinum-edge-proxy | grep -oE 'path=[^ ;]+' | cut -d= -f2")
    state["bun"] = bun
    log(f"edge runs {bun}; edge DB URL params: " +
        (host(ip, "sudo -n grep -oE '^DATABASE_URL=.*' /etc/platinum/edge-proxy.env | grep -oE '[?].*' | sed -E 's/(password)=[^&]*/\\1=***/' || echo none") or "none"))
    short = urllib.parse.urlparse(urls[0]).hostname
    unhinted = (f"curl -s -o /dev/null -D /tmp/fp-h -w '%{{http_code}} %{{time_total}}' --max-time 10 "
                f"-H 'Host: {short}' http://127.0.0.1:80/index.html; echo \" $(grep -i x-pt-edge-verdict /tmp/fp-h | tr -d '\\r')\"")

    # ── A. the database goes silent (the 2026-11-11 shape) ──
    log("A: start a database on the edge's loopback DATABASE_URL that accepts queries and never answers")
    subprocess.run(["scp", "-q", "-i", HOSTKEY, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no",
                    FIXTURE, RUNNER, f"{HOST_USER}@{ip}:/tmp/"], check=True, timeout=60)
    start_pg = lambda mode: host(ip, f"mkdir -p /tmp/fp3249 && mv -f /tmp/fakePostgres.fixture.ts /tmp/edge-fakepg.ts /tmp/fp3249/ 2>/dev/null; cd /tmp/fp3249 && "
                                     f"(FAKEPG_FIXTURE=/tmp/fp3249/fakePostgres.fixture.ts FAKEPG_PORT=5432 FAKEPG_MODE={mode} "
                                     f"setsid nohup {bun} run edge-fakepg.ts >fakepg-{mode}.log 2>&1 & echo $! > fakepg.pid); sleep 2; "
                                     f"cat fakepg-{mode}.log | head -2; ss -ltn | grep -c '127.0.0.1:5432'")
    stop_pg = lambda: host(ip, "[ -f /tmp/fp3249/fakepg.pid ] && kill $(cat /tmp/fp3249/fakepg.pid) 2>/dev/null; sleep 1; ss -ltn | grep -c '127.0.0.1:5432' || true")
    state["stop_pg"] = stop_pg
    log("fake pg:", start_pg("hang").replace("\n", " | "))
    a_since = host(ip, "date -u '+%Y-%m-%d %H:%M:%S'")
    r1 = host(ip, unhinted); log(f"A1 unhinted lookup, database silent: {r1}")
    r2 = host(ip, unhinted); log(f"A2 the next one, breaker open:       {r2}")
    with cf.ThreadPoolExecutor(12) as ex:
        res = list(ex.map(lambda u: get(u, 30), urls * 4))
    ok = sum(1 for st, body, _, _ in res if st == 200 and "fp-3249" in body)
    worst = max(dt for _, _, dt, _ in res)
    log(f"A3 previews through the CP (signed hint) while the database is silent: {ok}/{len(res)} served 200, slowest {worst*1000:.0f} ms")
    time.sleep(7)
    r3 = host(ip, unhinted); log(f"A4 after the breaker window, database still silent: {r3}")
    log("fake pg:", stop_pg().replace("\n", " | "), "->", start_pg("answer").replace("\n", " | "))
    time.sleep(6)
    r4 = host(ip, unhinted); log(f"A5 database answers again (fresh pool): {r4}")
    log("fake pg stopped:", stop_pg())
    log("A edge journal:\n" + host(ip, f"sudo -n journalctl -u platinum-edge-proxy --since '{a_since}' -o cat --no-pager | "
                                      f"grep -E 'gave no answer|edge-route\\] last|pool|breaker|unavailable' | tail -12"))
    c1, t1, v1 = verdict(r1); c2, t2, v2 = verdict(r2); c3, t3, v3 = verdict(r3); c4, _, v4 = verdict(r4)
    check("A1 silent database costs a fast 503", c1 == 503 and v1 == "route-lookup-unavailable" and t1 < 2.5, r1)
    check("A2 the breaker sheds the next lookup", c2 == 503 and t2 < 0.2, r2)
    check("A3 hinted previews serve with the database silent", ok == len(res), f"{ok}/{len(res)} 200, slowest {worst*1000:.0f} ms")
    check("A4 still a fast 503 after the breaker window", c3 == 503 and v3 == "route-lookup-unavailable" and t3 < 2.5, r3)
    check("A5 a fresh pool once the database answers", c4 == 404 and v4 == "no-such-sandbox", r4)
    RESULT["A"] = {"unhinted_silent": r1, "breaker": r2, "previews_ok": f"{ok}/{len(res)}", "slowest_ms": round(worst * 1000),
                   "after_breaker": r3, "db_back": r4}

    # ── B. the edge process hangs ──
    pid = host(ip, "systemctl show -p MainPID --value platinum-edge-proxy")
    state["pid"] = pid
    b_since = host(ip, "date -u '+%Y-%m-%d %H:%M:%S'")
    log(f"B: SIGSTOP the edge (pid {pid}); nothing else is touched")
    host(ip, f"sudo -n kill -STOP {pid}")
    t_stop = time.time()
    shots = []

    def load():
        with cf.ThreadPoolExecutor(32) as ex:
            futs = []
            for i in range(15):
                for u in urls:
                    futs.append((time.time() - t_stop, u, ex.submit(get, u, 90)))
                time.sleep(3)
            for t, u, f in futs:
                st, body, dt, hd = f.result()
                shots.append((round(t, 1), u.split("//")[1].split(".")[0], st, round(dt, 1),
                              hd.get("x-pt-edge-verdict") or hd.get("X-Pt-Edge-Verdict") or ""))
    lt = threading.Thread(target=load)
    lt.start()
    t_restart = None
    while time.time() - t_stop < 240:
        now = host(ip, "systemctl show -p MainPID --value platinum-edge-proxy")
        if now and now != pid and now != "0":
            t_restart = time.time() - t_stop
            log(f"B: edge restarted without a human: new pid {now} at +{t_restart:.0f} s")
            break
        time.sleep(5)
    state["restarted"] = t_restart is not None
    t_ok = None
    if t_restart is not None:
        while time.time() - t_stop < 300:
            if all(get(u, 10)[0] == 200 for u in urls):
                t_ok = time.time() - t_stop
                break
            time.sleep(2)
        log(f"B: every preview serves 200 again at +{t_ok:.0f} s" if t_ok else "B: previews did not recover in 300 s")
    lt.join()
    fails = [s for s in shots if s[2] != 200]
    log(f"B: {len(shots)} preview requests during the hang, {len(fails)} failed; first failures: {fails[:6]}")
    log("B watchdog journal:\n" + host(ip, f"sudo -n journalctl -u platinum-edge-watchdog --since '{b_since}' -o short-iso --no-pager | grep -v 'Started\\|Starting\\|Finished\\|Deactivated' | tail -12"))
    time.sleep(20)
    _, ev = api("GET", f"/internal/admin/events?since_hours=0.5&host_id={hid}&limit=200", token=ADM)
    ev = ev if isinstance(ev, list) else []
    keep = [e for e in ev if e.get("kind", "").startswith("edge") or e.get("kind") in ("host_cordoned", "host_uncordoned", "host_recovered")]
    log("B CP host events (this host, last 30 min):\n" + "\n".join(f"  {e['ts'][:19]} {e['kind']} {e['severity']} {(e.get('message') or '')[:120]}" for e in reversed(keep)))
    h_now = hosts_by_id().get(hid, {})
    cordon = (h_now.get('metadata') or {}).get('cordonReason') or h_now.get('cordon_reason')
    log(f"B host now: state={h_now.get('state')} cordon={cordon} edgeRouteSource={(h_now.get('metadata') or {}).get('edgeRouteSource')}")
    kinds = [e.get("kind") for e in keep]
    check("B1 the watchdog restarts a hung edge, no human", t_restart is not None and t_restart < 120, f"restart at +{t_restart:.0f} s" if t_restart else "no restart in 240 s")
    check("B2 every preview serves again", t_ok is not None, f"all 200 at +{t_ok:.0f} s" if t_ok else "not in 300 s")
    check("B3 the CP records edge_preview_failing", "edge_preview_failing" in kinds, f"{kinds.count('edge_preview_failing')} event(s)")
    check("B4 the CP probe cordons and lifts the host", "edge_unreachable" in kinds and "edge_reachable" in kinds, ", ".join(dict.fromkeys(kinds)))
    check("B5 the host ends ready and uncordoned", h_now.get("state") == "ready" and not cordon, f"state={h_now.get('state')} cordon={cordon}")
    RESULT["B"] = {"restart_after_s": t_restart and round(t_restart), "previews_ok_after_s": t_ok and round(t_ok),
                   "requests": len(shots), "failed": len(fails),
                   "edge_preview_failing": sum(1 for e in keep if e.get("kind") == "edge_preview_failing")}


if __name__ == "__main__":
    boxes, state = [], {}
    try:
        main(boxes, state)
    finally:
        ip = state.get("ip")
        if ip:
            if state.get("stop_pg"):
                state["stop_pg"]()
            if state.get("pid") and not state.get("restarted"):
                host(ip, f"sudo -n kill -CONT {state['pid']}")
            if host(ip, "systemctl is-active platinum-edge-proxy") != "active":
                host(ip, "sudo -n systemctl restart platinum-edge-proxy")
            log(f"cleanup: edge {host(ip, 'systemctl is-active platinum-edge-proxy')}, 5432 listeners {host(ip, 'ss -ltn | grep -c 127.0.0.1:5432 || true')}")
        for sid in boxes:
            api("DELETE", f"/v1/sandboxes/{sid}")
        log(f"cleanup: deleted {len(boxes)} sandboxes")
        print("RESULT " + json.dumps(RESULT), flush=True)
        failed = [n for n, ok, _ in CHECKS if not ok]
        print(f"{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed" + (f"; FAILED: {', '.join(failed)}" if failed else ""), flush=True)
        if failed or len(CHECKS) < 10:
            raise SystemExit(1)
